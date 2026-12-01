/**
 * Full logical backup of all Prisma models, plus uploaded files under `uploads/`.
 * Usage: `npx ts-node ./prisma/backup-restore/backup.ts` or `npm run db:backup`
 * Options: `--out=path` or env `BACKUP_FILE`.
 * Default: `uploads/db-backups/backup-YYYY-MM-DD.tar` (hospital timezone date).
 * The tar contains `database.json.gz` and `uploads/...`, excluding
 * `db-backups`, `helty-desktop`, and `imsh-android`.
 * If you see P2022 (column does not exist): the database is behind `schema.prisma` — run
 * `npx prisma migrate deploy` in that environment. Optional: `BACKUP_SKIP_SCHEMA_MISMATCH=1` skips
 * failing models (partial backup; not recommended for production DR).
 */
import 'dotenv/config';
import { join } from 'path';
import { createScriptPrismaClient } from './lib/prisma-client';
import {
  DB_BACKUP_DIR,
  scheduledBackupFilename,
} from '../../src/modules/db-backup/lib/backup-paths';
import { writeBackupBundle } from '../../src/modules/db-backup/lib/backup-bundle';
import { createBackupPayload } from '../../src/modules/db-backup/lib/create-backup-payload';

function parseCli(): { outPath: string } {
  let outPath =
    process.env.BACKUP_FILE ?? join(DB_BACKUP_DIR, scheduledBackupFilename());
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--out=')) {
      outPath = arg.slice('--out='.length);
    }
  }
  return { outPath };
}

async function main(): Promise<void> {
  const { outPath } = parseCli();
  const prisma = createScriptPrismaClient();
  await prisma.$connect();

  try {
    const { payload, totalRows } = await createBackupPayload(prisma);
    const { path, sizeBytes, fileCount } = await writeBackupBundle(
      outPath,
      payload,
    );
    console.log(
      `Backup written to ${path} (${totalRows} rows, ${fileCount} uploaded files, ${sizeBytes} bytes)`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
