import { randomBytes } from 'crypto';
import { once } from 'events';
import {
  createReadStream,
  createWriteStream,
  type Dirent,
} from 'fs';
import { mkdir, readdir, rename, rm, stat } from 'fs/promises';
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'path';
import { Readable, Writable } from 'stream';
import { finished } from 'stream/promises';
import { createGunzip, gunzipSync, gzipSync } from 'zlib';
import { stringifyBackupPayload } from './stringify-backup';

/** Gzipped database JSON stored as the first entry in a backup tar. */
export const BACKUP_DATABASE_ENTRY = 'database.json.gz';

const USTAR_MAX_SIZE = 8 ** 11 - 1;
const UPLOAD_ENTRY_PREFIX = 'uploads/';

/**
 * Top-level uploads folders that are not patient or clinical files.
 * Backup archives must not include themselves, and the desktop/Android
 * installers are distributed separately.
 */
const SKIP_UPLOAD_DIRS = new Set([
  'db-backups',
  'helty-desktop',
  'imsh-android',
]);

function isSkippedUploadRel(rel: string): boolean {
  const top = rel.split('/')[0];
  return SKIP_UPLOAD_DIRS.has(top);
}

export function defaultUploadsRoot(): string {
  return join(process.cwd(), 'uploads');
}

export function isBackupBundlePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.tar') || lower.endsWith('.tar.gz');
}

export type WriteBackupBundleResult = {
  path: string;
  sizeBytes: number;
  fileCount: number;
};

/**
 * Writes an uncompressed tar:
 * - `database.json.gz` — logical database backup
 * - `uploads/...` — files under the uploads root, except `db-backups`,
 *   `helty-desktop`, and `imsh-android`
 *
 * File bytes are copied as stored. Only the database JSON is gzipped, so
 * photos, PDFs, and videos are not compressed a second time.
 */
export async function writeBackupBundle(
  outPath: string,
  payload: object,
  options?: { uploadsRoot?: string },
): Promise<WriteBackupBundleResult> {
  const uploadsRoot = options?.uploadsRoot ?? defaultUploadsRoot();
  const planned = await countUploadFiles(uploadsRoot);
  const meta = (payload as { _meta?: unknown })._meta;
  if (meta && typeof meta === 'object') {
    (meta as Record<string, unknown>).uploadFileCount = planned;
  }

  const partial = `${outPath}.partial`;
  await mkdir(dirname(outPath), { recursive: true });
  const out = createWriteStream(partial);
  const done = finished(out);
  let fileCount = 0;
  try {
    const json = stringifyBackupPayload(payload);
    const databaseGz = gzipSync(Buffer.from(json, 'utf8'));
    await writeFileEntry(out, BACKUP_DATABASE_ENTRY, databaseGz);
    fileCount = await writeUploadEntries(out, uploadsRoot);
    await writeChunk(out, Buffer.alloc(1024));
    out.end();
    await done;
  } catch (err) {
    out.destroy();
    await done.catch(() => undefined);
    await rm(partial, { force: true });
    throw err;
  }

  try {
    await rm(outPath, { force: true });
    await rename(partial, outPath);
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  }

  const sizeBytes = (await stat(outPath)).size;
  return { path: outPath, sizeBytes, fileCount };
}

/**
 * Reads `database.json.gz` from the bundle, runs `onDatabase`, then copies
 * `uploads/...` entries back onto disk. Upload files are not written if the
 * database restore throws.
 */
export async function consumeBackupBundle(
  filePath: string,
  onDatabase: (databaseJson: string) => Promise<void>,
  options?: { uploadsRoot?: string },
): Promise<{ filesRestored: number }> {
  const uploadsRoot = options?.uploadsRoot ?? defaultUploadsRoot();
  const stream = openBundleStream(filePath);
  const reader = new ByteReader(stream);
  let filesRestored = 0;
  let sawDatabase = false;
  let pendingPax: Record<string, string> = {};

  try {
    for (;;) {
      const header = await reader.read(512);
      if (!header || isZeroBlock(header)) break;
      if (!tarChecksumOk(header)) {
        throw new Error('Corrupt backup archive (bad tar checksum)');
      }

      const typeflag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
      let size = parseOctal(header.subarray(124, 136));
      let name = ustarName(header);
      if (pendingPax.path) name = pendingPax.path;
      if (pendingPax.size != null) size = Number(pendingPax.size);
      const carried = pendingPax;
      pendingPax = {};

      if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L') {
        const body = await readExact(reader, size);
        await reader.discard(padLength(size));
        if (typeflag === 'L') {
          pendingPax = {
            ...carried,
            path: body.toString('utf8').replace(/\0+$/, ''),
          };
        } else {
          pendingPax = { ...carried, ...parsePax(body) };
        }
        continue;
      }

      if (typeflag === '5') {
        await reader.discard(size + padLength(size));
        continue;
      }

      if (typeflag !== '0') {
        await reader.discard(size + padLength(size));
        continue;
      }

      const entryName = normalizeEntryName(name);
      if (entryName === BACKUP_DATABASE_ENTRY || entryName === 'database.json') {
        const body = await readExact(reader, size);
        await reader.discard(padLength(size));
        if (sawDatabase) continue;
        const json =
          entryName === BACKUP_DATABASE_ENTRY
            ? gunzipSync(body).toString('utf8')
            : body.toString('utf8');
        sawDatabase = true;
        await onDatabase(json);
        continue;
      }

      const dest = resolveBackupUploadDestination(entryName, uploadsRoot);
      if (!dest) {
        await reader.discard(size + padLength(size));
        continue;
      }
      if (!sawDatabase) {
        throw new Error(
          'Backup archive lists uploaded files before the database snapshot',
        );
      }
      await writeExactToFile(reader, size, dest);
      await reader.discard(padLength(size));
      filesRestored++;
    }
  } finally {
    stream.destroy();
  }

  if (!sawDatabase) {
    throw new Error(`Backup archive is missing ${BACKUP_DATABASE_ENTRY}`);
  }
  return { filesRestored };
}

/**
 * Maps a tar entry onto a path inside `uploadsRoot`.
 * Returns null for entries that are not uploaded files, including path traversal.
 */
export function resolveBackupUploadDestination(
  entryName: string,
  uploadsRoot: string,
): string | null {
  const name = normalizeEntryName(entryName);
  if (!name.startsWith(UPLOAD_ENTRY_PREFIX)) return null;
  const rel = name.slice(UPLOAD_ENTRY_PREFIX.length);
  if (!rel || rel.endsWith('/')) return null;
  const parts = rel.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return null;
  }
  if (isSkippedUploadRel(rel)) return null;
  const root = resolve(uploadsRoot);
  const dest = resolve(root, ...parts);
  const back = relative(root, dest);
  if (!back || back.startsWith('..') || isAbsolute(back)) return null;
  return dest;
}

async function countUploadFiles(uploadsRoot: string): Promise<number> {
  let count = 0;
  await walkUploadFiles(uploadsRoot, async () => {
    count++;
  });
  return count;
}

async function writeUploadEntries(
  out: Writable,
  uploadsRoot: string,
): Promise<number> {
  let count = 0;
  await walkUploadFiles(uploadsRoot, async (abs, rel) => {
    let size: number;
    try {
      const info = await stat(abs);
      if (!info.isFile()) return;
      size = info.size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    await writeFileEntryFromDisk(out, `${UPLOAD_ENTRY_PREFIX}${rel}`, abs, size);
    count++;
  });
  return count;
}

async function walkUploadFiles(
  uploadsRoot: string,
  visit: (abs: string, relPosix: string) => Promise<void>,
): Promise<void> {
  async function walk(dir: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const abs = join(dir, ent.name);
      const rel = relative(uploadsRoot, abs).split(sep).join('/');
      if (ent.isDirectory()) {
        if (isSkippedUploadRel(rel)) continue;
        await walk(abs);
        continue;
      }
      if (!ent.isFile()) continue;
      await visit(abs, rel);
    }
  }
  await walk(uploadsRoot);
}

function openBundleStream(filePath: string): Readable {
  const raw = createReadStream(filePath);
  if (!filePath.toLowerCase().endsWith('.gz')) return raw;
  const gunzip = createGunzip();
  raw.on('error', (err) => gunzip.destroy(err));
  raw.pipe(gunzip);
  return gunzip;
}

async function writeFileEntry(
  out: Writable,
  name: string,
  body: Buffer,
): Promise<void> {
  await writeTarHeader(out, name, body.length);
  if (body.length > 0) await writeChunk(out, body);
  await writePadding(out, body.length);
}

async function writeFileEntryFromDisk(
  out: Writable,
  name: string,
  abs: string,
  size: number,
): Promise<void> {
  await writeTarHeader(out, name, size);
  if (size === 0) return;
  const rs = createReadStream(abs, { start: 0, end: size - 1 });
  let written = 0;
  try {
    for await (const chunk of rs) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      written += buf.length;
      await writeChunk(out, buf);
    }
  } catch (err) {
    rs.destroy();
    throw err;
  }
  if (written !== size) {
    throw new Error(`Upload changed while it was being backed up (${name})`);
  }
  await writePadding(out, size);
}

async function writeTarHeader(
  out: Writable,
  name: string,
  size: number,
): Promise<void> {
  const pax: Record<string, string> = {};
  if (Buffer.byteLength(name) > 100 || /[^\u0000-\u007F]/.test(name)) {
    pax.path = name;
  }
  if (size > USTAR_MAX_SIZE) {
    pax.size = String(size);
  }
  if (Object.keys(pax).length > 0) {
    const body = encodePax(pax);
    await writeUstarHeader(out, {
      name: 'PaxHeader',
      size: body.length,
      typeflag: 'x',
    });
    await writeChunk(out, body);
    await writePadding(out, body.length);
  }
  await writeUstarHeader(out, {
    name: pax.path ? 'file' : name,
    size: pax.size ? 0 : size,
    typeflag: '0',
  });
}

async function writeUstarHeader(
  out: Writable,
  opts: { name: string; size: number; typeflag: string },
): Promise<void> {
  const buf = Buffer.alloc(512);
  const nameBytes = Buffer.from(opts.name, 'utf8');
  if (nameBytes.length > 100) {
    throw new Error(`tar entry name exceeds 100 bytes: ${opts.name}`);
  }
  nameBytes.copy(buf, 0);
  writeOctal(buf, 100, 8, 0o644);
  writeOctal(buf, 108, 8, 0);
  writeOctal(buf, 116, 8, 0);
  writeOctal(buf, 124, 12, opts.size);
  writeOctal(buf, 136, 12, Math.floor(Date.now() / 1000));
  buf.fill(0x20, 148, 156);
  buf[156] = opts.typeflag.charCodeAt(0);
  buf.write('ustar\0', 257, 'ascii');
  buf.write('00', 263, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += buf[i];
  buf.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  buf[154] = 0;
  buf[155] = 0x20;
  await writeChunk(out, buf);
}

function writeOctal(
  buf: Buffer,
  offset: number,
  length: number,
  value: number,
): void {
  const max = 8 ** (length - 1);
  if (value < 0 || value >= max) {
    throw new Error(`tar numeric field overflow: ${value}`);
  }
  buf.write(value.toString(8).padStart(length - 1, '0'), offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

async function writePadding(out: Writable, size: number): Promise<void> {
  const pad = padLength(size);
  if (pad > 0) await writeChunk(out, Buffer.alloc(pad));
}

function padLength(size: number): number {
  const rem = size % 512;
  return rem === 0 ? 0 : 512 - rem;
}

function writeChunk(stream: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error | null) => {
      if (settled) return;
      settled = true;
      stream.removeListener('error', onError);
      if (err) reject(err);
      else resolve();
    };
    const onError = (err: Error) => finish(err);
    stream.on('error', onError);
    try {
      if (stream.write(chunk)) finish();
      else stream.once('drain', () => finish());
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

class ByteReader {
  private readonly bufs: Buffer[] = [];
  private buffered = 0;
  private ended = false;
  private error: Error | null = null;
  private waiter: (() => void) | null = null;

  constructor(private readonly stream: Readable) {
    stream.on('data', (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.bufs.push(buf);
      this.buffered += buf.length;
      stream.pause();
      this.wake();
    });
    stream.on('end', () => {
      this.ended = true;
      this.wake();
    });
    stream.on('error', (err: Error) => {
      this.error = err;
      this.wake();
    });
    stream.pause();
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  async read(n: number): Promise<Buffer | null> {
    while (this.buffered < n && !this.ended && !this.error) {
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
        this.stream.resume();
        if (this.buffered >= n || this.ended || this.error) {
          this.waiter = null;
          resolve();
        }
      });
    }
    if (this.error && this.buffered < n) throw this.error;
    if (this.buffered === 0) return null;
    if (this.buffered < n) {
      throw new Error(
        `Unexpected end of backup archive (needed ${n} bytes, got ${this.buffered})`,
      );
    }
    const out = Buffer.alloc(n);
    let filled = 0;
    while (filled < n) {
      const head = this.bufs[0];
      const need = n - filled;
      if (head.length <= need) {
        head.copy(out, filled);
        filled += head.length;
        this.buffered -= head.length;
        this.bufs.shift();
      } else {
        head.copy(out, filled, 0, need);
        this.bufs[0] = head.subarray(need);
        filled += need;
        this.buffered -= need;
      }
    }
    return out;
  }

  async discard(n: number): Promise<void> {
    let left = n;
    while (left > 0) {
      const chunk = await this.read(Math.min(left, 64 * 1024));
      if (!chunk) throw new Error('Unexpected end of backup archive');
      left -= chunk.length;
    }
  }
}

async function readExact(reader: ByteReader, size: number): Promise<Buffer> {
  if (size === 0) return Buffer.alloc(0);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`Invalid backup entry size: ${size}`);
  }
  const out = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const chunk = await reader.read(Math.min(size - offset, 1024 * 1024));
    if (!chunk) throw new Error('Unexpected end of backup archive');
    chunk.copy(out, offset);
    offset += chunk.length;
  }
  return out;
}

async function writeExactToFile(
  reader: ByteReader,
  size: number,
  dest: string,
): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  const partial = join(
    dirname(dest),
    `.${randomBytes(6).toString('hex')}-${dest.split(sep).pop()}.partial`,
  );
  const ws = createWriteStream(partial);
  const done = finished(ws);
  let left = size;
  try {
    while (left > 0) {
      const chunk = await reader.read(Math.min(left, 1024 * 1024));
      if (!chunk) throw new Error('Unexpected end of backup archive');
      if (!ws.write(chunk)) await once(ws, 'drain');
      left -= chunk.length;
    }
    ws.end();
    await done;
    await rm(dest, { force: true });
    await rename(partial, dest);
  } catch (err) {
    ws.destroy();
    await done.catch(() => undefined);
    await rm(partial, { force: true });
    throw err;
  }
}

function normalizeEntryName(entryName: string): string {
  let name = entryName.replace(/\\/g, '/');
  while (name.startsWith('./')) name = name.slice(2);
  return name;
}

function ustarName(header: Buffer): string {
  const name = readCString(header, 0, 100);
  const prefix = readCString(header, 345, 155);
  return prefix ? `${prefix}/${name}` : name;
}

function readCString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}

function isZeroBlock(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function tarChecksumOk(header: Buffer): boolean {
  const raw = header.toString('ascii', 148, 156).replace(/\0/g, '').trim();
  const expected = parseInt(raw, 8);
  if (!Number.isFinite(expected)) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : header[i];
  }
  return sum === expected;
}

function parseOctal(field: Buffer): number {
  const text = field.toString('ascii').replace(/\0.*$/s, '').trim();
  if (!text) return 0;
  const value = parseInt(text, 8);
  if (!Number.isFinite(value)) {
    throw new Error('Invalid tar numeric field');
  }
  return value;
}

function parsePax(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    if (space < 0) break;
    const len = Number(body.toString('ascii', offset, space));
    if (!Number.isInteger(len) || len <= 0 || offset + len > body.length) break;
    const record = body.subarray(offset, offset + len);
    const eq = record.indexOf(0x3d);
    const sp = record.indexOf(0x20);
    if (eq > sp) {
      const key = record.subarray(sp + 1, eq).toString('utf8');
      let value = record.subarray(eq + 1).toString('utf8');
      if (value.endsWith('\n')) value = value.slice(0, -1);
      out[key] = value;
    }
    offset += len;
  }
  return out;
}

function encodePax(records: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [key, value] of Object.entries(records)) {
    const suffix = ` ${key}=${value}\n`;
    let length = Buffer.byteLength(suffix) + 1;
    let encoded: Buffer | null = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const record = `${length}${suffix}`;
      const bytes = Buffer.byteLength(record);
      if (bytes === length) {
        encoded = Buffer.from(record);
        break;
      }
      length = bytes;
    }
    if (!encoded) throw new Error(`Could not encode tar pax record for ${key}`);
    parts.push(encoded);
  }
  return Buffer.concat(parts);
}
