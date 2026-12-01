import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  consumeBackupBundle,
  resolveBackupUploadDestination,
  writeBackupBundle,
} from './backup-bundle';

describe('backup bundle', () => {
  let root: string;
  let uploads: string;
  let restored: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'helty-backup-'));
    uploads = join(root, 'uploads');
    restored = join(root, 'restored-uploads');
    mkdirSync(uploads, { recursive: true });
    mkdirSync(restored, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('stores uploaded files and skips backups, desktop, and android builds', async () => {
    const avatar = Buffer.from([0, 1, 2, 255, 10, 13]);
    const scan = Buffer.alloc(2000, 7);
    mkdirSync(join(uploads, 'patients', 'p1'), { recursive: true });
    mkdirSync(join(uploads, 'lab-reports'), { recursive: true });
    mkdirSync(join(uploads, 'radiology', 'img 1'), { recursive: true });
    mkdirSync(join(uploads, 'health-content'), { recursive: true });
    mkdirSync(join(uploads, 'db-backups'), { recursive: true });
    mkdirSync(join(uploads, 'helty-desktop', 'tmp'), { recursive: true });
    mkdirSync(join(uploads, 'imsh-android'), { recursive: true });
    mkdirSync(join(uploads, 'tickets', 't1'), { recursive: true });

    writeFileSync(join(uploads, 'patients', 'p1', 'avatar.jpg'), avatar);
    writeFileSync(join(uploads, 'lab-reports', 'report.pdf'), Buffer.from('%PDF'));
    writeFileSync(join(uploads, 'radiology', 'img 1', 'scan.bin'), scan);
    writeFileSync(join(uploads, 'health-content', 'фото.png'), Buffer.from('png'));
    writeFileSync(join(uploads, 'tickets', 't1', 'empty.txt'), Buffer.alloc(0));
    writeFileSync(join(uploads, 'db-backups', 'old.tar'), Buffer.from('skip-me'));
    writeFileSync(
      join(uploads, 'helty-desktop', 'tmp', 'chunk.bin'),
      Buffer.from('partial'),
    );
    writeFileSync(join(uploads, 'helty-desktop', 'Helty.exe'), Buffer.from('MZ'));
    writeFileSync(join(uploads, 'imsh-android', 'app.apk'), Buffer.from('apk'));

    const archive = join(root, 'backup-test.tar');
    const payload = {
      Patient: [{ id: 'p1', avatarUrl: '/uploads/patients/p1/avatar.jpg' }],
      _meta: { version: 1 },
    };
    const written = await writeBackupBundle(archive, payload, {
      uploadsRoot: uploads,
    });

    expect(written.fileCount).toBe(5);
    expect((payload._meta as { uploadFileCount: number }).uploadFileCount).toBe(5);

    let databaseJson = '';
    const { filesRestored } = await consumeBackupBundle(
      archive,
      async (json) => {
        databaseJson = json;
      },
      { uploadsRoot: restored },
    );

    expect(filesRestored).toBe(5);
    const parsed = JSON.parse(databaseJson) as {
      Patient: { avatarUrl: string }[];
      _meta: { uploadFileCount: number };
    };
    expect(parsed.Patient[0].avatarUrl).toBe('/uploads/patients/p1/avatar.jpg');
    expect(parsed._meta.uploadFileCount).toBe(5);
    expect(readFileSync(join(restored, 'patients', 'p1', 'avatar.jpg'))).toEqual(
      avatar,
    );
    expect(readFileSync(join(restored, 'lab-reports', 'report.pdf')).toString()).toBe(
      '%PDF',
    );
    expect(readFileSync(join(restored, 'radiology', 'img 1', 'scan.bin'))).toEqual(
      scan,
    );
    expect(readFileSync(join(restored, 'health-content', 'фото.png')).toString()).toBe(
      'png',
    );
    expect(readFileSync(join(restored, 'tickets', 't1', 'empty.txt'))).toEqual(
      Buffer.alloc(0),
    );
    expect(() => readFileSync(join(restored, 'db-backups', 'old.tar'))).toThrow();
    expect(() =>
      readFileSync(join(restored, 'helty-desktop', 'Helty.exe')),
    ).toThrow();
    expect(() =>
      readFileSync(join(restored, 'helty-desktop', 'tmp', 'chunk.bin')),
    ).toThrow();
    expect(() => readFileSync(join(restored, 'imsh-android', 'app.apk'))).toThrow();
  });

  it('does not write uploads when the database restore fails', async () => {
    mkdirSync(join(uploads, 'patients'), { recursive: true });
    writeFileSync(join(uploads, 'patients', 'a.jpg'), Buffer.from('pic'));
    const archive = join(root, 'backup-fail.tar');
    await writeBackupBundle(archive, { Patient: [] }, { uploadsRoot: uploads });

    await expect(
      consumeBackupBundle(
        archive,
        async () => {
          throw new Error('database restore failed');
        },
        { uploadsRoot: restored },
      ),
    ).rejects.toThrow('database restore failed');

    expect(() => readFileSync(join(restored, 'patients', 'a.jpg'))).toThrow();
  });

  it('rejects upload paths that escape the uploads directory', () => {
    const rootDir = join(root, 'uploads');
    expect(
      resolveBackupUploadDestination('uploads/patients/a.jpg', rootDir),
    ).toBe(join(rootDir, 'patients', 'a.jpg'));
    expect(
      resolveBackupUploadDestination('uploads/../../secret.txt', rootDir),
    ).toBeNull();
    expect(
      resolveBackupUploadDestination('uploads/patients/../../secret.txt', rootDir),
    ).toBeNull();
    expect(resolveBackupUploadDestination('../secret.txt', rootDir)).toBeNull();
    expect(
      resolveBackupUploadDestination('uploads/db-backups/backup.tar', rootDir),
    ).toBeNull();
    expect(
      resolveBackupUploadDestination('uploads/helty-desktop/Helty.exe', rootDir),
    ).toBeNull();
    expect(
      resolveBackupUploadDestination('uploads/imsh-android/app.apk', rootDir),
    ).toBeNull();
    expect(resolveBackupUploadDestination('database.json.gz', rootDir)).toBeNull();
  });
});
