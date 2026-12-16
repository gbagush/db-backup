# MySQL Auto Backup to Google Drive

## Brief

- Dump **satu** database MySQL/MariaDB menggunakan `mysqldump`
- Kompresi hasil dump dengan gzip (`.sql.gz`)
- Upload arsip ke Google Drive (resumable upload, modul yang sudah ada)
- Storage target `local` dan `gdrive` via `STORAGE_TARGETS` (bisa local-only)
- Retensi lokal dan Drive berbasis jumlah arsip terbaru per database
- Notifikasi Discord webhook (satu pesan per run, diedit di tempat)
- Dijadwalkan via systemd timer (default tiap 2 jam, retensi 24 arsip)

Project baru terpisah di `/home/bagus/Projects/mc-server/db-backup`.
Project `backup-script` (Pterodactyl) tidak diubah. Modul Google Drive, lock,
logger, dan OAuth helper disalin dari project tersebut.

**Tidak ada setup database.** Pakai kredensial database yang sudah dibuat
Pterodactyl (tab Databases di panel). User database bawaan Pterodactyl punya
`ALL PRIVILEGES` pada database miliknya, jadi cukup untuk `mysqldump`.

**Tidak ada rclone, tidak ada socks/proxy.** MySQL konek langsung; Drive pakai
modul upload bawaan.

## Keputusan Teknis

| Aspek           | Pilihan                                                                               | Alasan                                               |
| --------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Bahasa          | Bun + TypeScript                                                                      | Menjalankan TS langsung, `fetch`/`node:*` kompatibel |
| Package manager | bun                                                                                   | `bun install`, lockfile `bun.lock`                   |
| Dump            | `mysqldump` + gzip via pipeline                                                       | Streaming, tidak memuat dump ke memori               |
| Kredensial      | Env vars + temp `--defaults-extra-file` (0600)                                        | Password tidak muncul di argv/proses list            |
| Format          | `.sql.gz`                                                                             | Ukuran kecil, mudah di-inspect/restore               |
| Scope database  | **Satu database** via env                                                             | Simple                                               |
| Upload Drive    | Drive REST API v3 resumable                                                           | Tidak perlu binary tambahan                          |
| OAuth           | Reuse `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`/`GOOGLE_REFRESH_TOKEN` yang sudah ada | Tanpa setup Google baru                              |
| Scheduler       | systemd timer                                                                         | `Persistent=true`, log via journald                  |
| Notifikasi      | Discord webhook                                                                       | Cukup untuk status sukses/gagal                      |
| Retensi Drive   | 24 file terbaru                                                                       | ~48 jam pada jadwal 2 jam                            |
| Retensi lokal   | `LOCAL_RETENTION` N arsip terbaru per database; staging dibersihkan N jam             | Konsisten dengan backup-script                       |

## Alur Utama

```
[1] Preflight: config, koneksi MySQL, target storage (Drive/folder/lokal), free disk
[2] mysqldump -> gzip -> backups/.staging/<db>/<db>-<timestamp>.sql.gz.part
[3] Verifikasi: gzip utuh + marker "-- Dump completed" + size/md5
[4] Rename .part -> final di staging
[5] Jika target local: move ke backups/<db>/<file>, retensi LOCAL_RETENTION
[6] Jika target gdrive: upload resumable, verifikasi size + md5, retensi Drive
[7] Jika local bukan target: hapus file staging (kecuali --keep-local)
[8] Notifikasi Discord + exit code
```

## Struktur Project

```
mysql-backup-script/
├── package.json              # type: module, scripts: start/dev/auth/typecheck/test/notify:test
├── tsconfig.json             # strict, NodeNext, target ES2022
├── .env.example
├── .gitignore                # .env, node_modules, dist, *.part, backups/, *.lock
├── README.md
├── PLAN.md
├── scripts/
│   ├── auth.ts               # copy dari backup-script
│   └── notify-test.ts        # adaptasi
├── src/
│   ├── index.ts              # entrypoint + CLI flag
│   ├── config.ts             # load .env + validasi (zod)
│   ├── run.ts                # pipeline utama
│   ├── mysql/
│   │   ├── credentials.ts    # temp defaults-extra-file 0600
│   │   ├── database.ts       # ping + cek akses DB
│   │   ├── dump.ts           # spawn mysqldump + gzip + timeout
│   │   └── verify.ts         # gzip test, marker, md5/sha256
│   ├── gdrive/               # copy auth, api, folders, retention, upload
│   ├── notify.ts             # adaptasi single-database
│   ├── lock.ts
│   ├── logger.ts
│   └── errors.ts
├── test/
│   ├── config.test.ts
│   ├── credentials.test.ts
│   ├── dump.test.ts
│   ├── verify.test.ts
│   ├── retention.test.ts
│   └── notify.test.ts
└── deploy/
    ├── mysql-backup.service
    └── mysql-backup.timer
```

Dependensi runtime: `zod`, `dotenv`, `google-auth-library`.
Dependensi dev: `typescript`, `@types/bun`, `@types/node`.
Runtime: Bun 1.3+ (menjalankan TS langsung; `tsc --noEmit` untuk typecheck).

## Phase 0 - Prasyarat

1. **Kredensial database**: buka panel Pterodactyl -> server -> **Databases**.
   Salin `Host`, `Port`, `Database`, `Username`, `Password` ke `.env`.
   User bawaan Pterodactyl sudah punya akses penuh ke database itu.
   Pastikan **Allow from** di database mengizinkan IP mesin ini (atau `%`).
2. **Google Drive**: tidak perlu setup baru. Copy `GOOGLE_CLIENT_ID`,
   `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` dari `.env` project
   `backup-script` ke `.env` project baru.
3. **Discord**: copy `DISCORD_WEBHOOK_URL` yang sudah ada (atau kosongkan).
4. **Server host**: Bun 1.3+ dan `mysqldump`/`mariadb-dump` tersedia.
5. Tidak perlu `CREATE USER`, tidak perlu `GRANT`, tidak perlu rclone.

## Phase 1 - Scaffold

1. `bun init` di `mysql-backup-script`, set `"type": "module"` dan
   `"engines": { "bun": ">=1.3" }`.
2. `bun add zod dotenv google-auth-library`; `bun add -d typescript @types/bun @types/node`.
3. Copy dari `backup-script`: `logger.ts`, `errors.ts`, `lock.ts`, `gdrive/`,
   `scripts/auth.ts`. Hapus dependensi Pterodactyl.
4. `errors.ts`: tambah `MySqlError` (exit 2) dan `DumpVerifyError` (exit 3);
   `UploadError` tetap exit 4.
5. `tsconfig.json`: `strict`, `module: NodeNext`, `moduleResolution: NodeNext`,
   `target: ES2022`, `types: ["bun", "node"]`, `noUncheckedIndexedAccess`.
6. Scripts:
   ```json
   {
     "dev": "bun --watch src/index.ts",
     "start": "bun src/index.ts",
     "auth": "bun scripts/auth.ts",
     "typecheck": "tsc --noEmit",
     "test": "bun test --timeout 15000",
     "notify:test": "bun scripts/notify-test.ts"
   }
   ```
7. `.gitignore`: `.env`, `node_modules/`, `dist/`, `backups/`, `*.part`, `*.lock`.

## Phase 2 - Konfigurasi (`.env`)

`.env.example`:

```env
# MySQL (salin dari panel Pterodactyl -> Databases)
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_DATABASE=server_db
MYSQL_USER=server_user
MYSQL_PASSWORD=
MYSQLDUMP_BIN=mysqldump
MYSQLDUMP_EXTRA_ARGS=
DUMP_TIMEOUT_MS=3600000
GZIP_LEVEL=6
VERIFY_GZIP=true

# Storage target
STORAGE_TARGETS=gdrive
# STORAGE_TARGET=gdrive  # legacy: gdrive | local | both

# Lokal
LOCAL_BACKUP_DIR=./backups
LOCAL_RETENTION=30
LOCAL_KEEP_FAILED_HOURS=24
MIN_FREE_DISK_MB=1024

# Google Drive (copy dari project backup-script)
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REFRESH_TOKEN=
GDRIVE_SCOPE=https://www.googleapis.com/auth/drive.file
GDRIVE_BASE_FOLDER=mysql-backups
GDRIVE_FOLDER_ID=
GDRIVE_CHUNK_SIZE=16777216
DRIVE_RETENTION=24

# Notifikasi
DISCORD_WEBHOOK_URL=
DISCORD_NOTIFY_ON=always
DISCORD_FOOTER=GaprokUtils
DISCORD_PROGRESS=true
DISCORD_PROGRESS_INTERVAL_MS=5000

# Umum
LOG_LEVEL=info
TZ=Asia/Jakarta
DRY_RUN=false
```

Validasi (`config.ts`, zod):

- `MYSQL_HOST`, `MYSQL_DATABASE`, `MYSQL_USER` wajib; port 1-65535.
- `MYSQL_PASSWORD` boleh kosong (socket auth) tapi maksudnya diisi dari panel.
- Nilai kredensial tidak boleh mengandung newline/CR.
- `GZIP_LEVEL` 1-9; `DUMP_TIMEOUT_MS > 0`; `MIN_FREE_DISK_MB >= 0`.
- `GDRIVE_CHUNK_SIZE` kelipatan 256 KiB dan >= 256 KiB.
- `DRIVE_RETENTION` 1-1000.
- Boolean diparse ketat (`true`/`false`).
- `STORAGE_TARGETS` berisi `local`/`gdrive` (dedupe); fallback legacy
  `STORAGE_TARGET=gdrive|local|both`.
- `LOCAL_RETENTION >= 1`.
- `GOOGLE_*` wajib hanya jika target `gdrive` aktif dan bukan `--dry-run`.
- `DISCORD_WEBHOOK_URL` opsional; jika diisi harus URL `https://`.

Nama file: `<db>-<YYYY-MM-DD_HH-mm-ss>.sql.gz` (TZ `Asia/Jakarta`), karakter
selain `[a-zA-Z0-9._-]` diganti `_`.

## Phase 3 - Lapisan MySQL

### 3.1 `mysql/credentials.ts`

- `mkdtemp(path.join(os.tmpdir(), "mysql-backup-"))`.
- Tulis `client.cnf` dengan mode `0600`:
  ```ini
  [client]
  host=...
  port=...
  user=...
  password="..."
  ```
- Escape `\` dan `"`, tolak newline/CR.
- Return path + fungsi `cleanup()`; cleanup dipanggil di `finally`.
- Password tidak pernah masuk argv/proses list.

### 3.2 `mysql/database.ts`

- Ping via `mysql --defaults-extra-file=... -e "SELECT 1"`.
- Verifikasi database ada dan bisa dibaca.
- Catat versi client & server untuk log.
- Error koneksi/akses -> `MySqlError` dengan pesan jelas.

### 3.3 `mysql/dump.ts`

- `spawn(MYSQLDUMP_BIN, [...])` dengan argumen dasar:
  `--defaults-extra-file=...`, `--single-transaction`, `--quick`,
  `--default-character-set=utf8mb4`, `--hex-blob`, `--no-tablespaces`,
  `--databases <db>`, plus `MYSQLDUMP_EXTRA_ARGS`.
- Opsi `--routines`/`--events` **tidak** dipakai default (hindari error
  privilege/definer). Dapat diaktifkan lewat `MYSQLDUMP_EXTRA_ARGS=--routines --events`.
- Pipeline: `child.stdout` -> `createGzip({ level })` -> hash transform -> `createWriteStream(<file>.part)`.
- Hitung MD5 + SHA-256 sambil menulis (MD5 untuk verifikasi Drive).
- Tangkap stderr (buffer maks 64 KiB) untuk pesan error.
- Timeout `DUMP_TIMEOUT_MS`: SIGTERM, lalu SIGKILL setelah 10 detik; hapus `.part`.
- Sukses hanya jika exit code 0, tidak ada signal, dan file > ambang minimum.
- Progress: log per 100 MiB byte tertulis (total tidak diketahui saat streaming).

### 3.4 `mysql/verify.ts`

- Stream `createGunzip` ke sink sambil menyimpan tail ~8 KiB.
- Wajib menemukan marker `-- Dump completed` (MySQL/MariaDB). Jika tidak ada ->
  dump dianggap tidak lengkap -> `DumpVerifyError`.
- `VERIFY_GZIP=true` default; bisa dimatikan untuk DB sangat besar.
- Catat size, md5, sha256 untuk log dan verifikasi upload.

## Phase 3.5 - OAuth Helper (`scripts/auth.ts`)

Disalin dari project lama; hanya dipakai jika refresh token perlu dibuat ulang:

1. Baca `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` dari `.env` atau argumen CLI.
2. Start HTTP server di `127.0.0.1:53682` (port bisa di-override).
3. Print URL consent dengan `access_type=offline&prompt=consent&scope=<GDRIVE_SCOPE>`.
4. Terima `code`, tukar via `POST https://oauth2.googleapis.com/token`.
5. Tulis/update `GOOGLE_REFRESH_TOKEN` ke `.env` (atau print bila `--print`).

## Phase 4 - Google Drive (`src/gdrive/`)

Disalin apa adanya dari `backup-script`:

- `auth.ts`: `OAuth2Client` + refresh token; `invalid_grant` -> `AuthExpiredError`.
- `api.ts`: wrapper `fetch` dengan base `https://www.googleapis.com`, retry
  429/5xx, `403 storageQuotaExceeded` -> `QuotaExceededError`.
- `folders.ts`: resolve/create `<GDRIVE_BASE_FOLDER>/<database>`; cache `folderId`
  selama satu run.
- `upload.ts`: resumable upload manual (chunk 16 MiB, `Content-Range`, resync via
  `bytes */<total>`, verifikasi size + md5).
- `retention.ts`: `files.list` (`orderBy=createdTime desc`, paginasi), fungsi murni
  `selectExpired(files, keep)`, hapus item ke-`keep+1` dst (concurrency 3).

Semua request menyertakan `supportsAllDrives=true`. Upload memakai
`application/gzip`.

## Phase 5 - Orchestrator (`src/run.ts`)

- Preflight: config, koneksi MySQL, token Drive, base folder, free disk >=
  `MIN_FREE_DISK_MB`.
- Pipeline: dump -> verify -> rename -> upload -> verifikasi -> cleanup lokal ->
  retensi Drive.
- File gagal upload disimpan lokal dan dibersihkan setelah
  `LOCAL_KEEP_FAILED_HOURS`; `.part` selalu dihapus.
- `--dry-run`: cek koneksi MySQL, OAuth, folder; tidak dump/upload/delete.
- `--keep-local`: pertahankan hasil dump yang sukses.
- Signal `SIGINT`/`SIGTERM`: hentikan child `mysqldump`, hapus `.part`, jangan
  hapus apa pun di Drive, exit 130.
- **Exit codes**: `0` sukses; `1` config; `2` koneksi/dump MySQL; `3` verifikasi
  dump; `4` Drive upload/auth; `7` lock aktif; `130` cancel.
- Cleanup/notifikasi yang gagal hanya warning, tidak mengubah exit code.

## Phase 6 - Notifikasi Discord (`src/notify.ts`)

- Adaptasi `notify.ts` project lama: parameter `target` = nama database.
- Satu pesan Discord per run, diedit di tempat:
  - **Backup Dimulai** -> POST sekali, simpan `messageId`.
  - **progress** -> PATCH pesan yang sama (di-throttle, default ~5s).
  - **success / failure** -> status, nama file, ukuran, durasi dump/upload,
    path Drive, jumlah retensi terhapus, error ringkas.
- Antrean edit agar status final tidak tertimpa progress yang telat.
- `DISCORD_NOTIFY_ON` (`always`/`failure`), retry 1x, timeout 10s.
- Kegagalan notifikasi tidak mengubah exit code.

## Phase 7 - CLI, Lock, Error Handling

- `src/index.ts` mengikuti pola project lama: parse argumen, `acquireLock`,
  panggil `runBackup`, map exit code via `AppError.exitCode`.
- Flag: `--dry-run`, `--keep-local`, `-h/--help`.
- `errors.ts`: `ConfigError` 1, `MySqlError` 2, `DumpVerifyError` 3,
  `UploadError`/`AuthExpiredError`/`QuotaExceededError` 4, `LocalStorageError` 5,
  `LockHeldError` 7.

## Phase 8 - Deployment

`deploy/mysql-backup.service`:

```ini
[Unit]
Description=MySQL auto backup to Google Drive
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
WorkingDirectory=/home/bagus/Projects/mc-server/db-backup
EnvironmentFile=/home/bagus/Projects/mc-server/db-backup/.env
ExecStart=/home/bagus/.bun/bin/bun /home/bagus/Projects/mc-server/db-backup/src/index.ts
Nice=10
IOSchedulingClass=idle
```

`deploy/mysql-backup.timer`:

```ini
[Unit]
Description=MySQL backup every 2 hours

[Timer]
OnCalendar=*-*-* 00/2:00:00
Persistent=true
RandomizedDelaySec=5m

[Install]
WantedBy=timers.target
```

Install:

```bash
mkdir -p ~/.config/systemd/user
cp deploy/mysql-backup.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now mysql-backup.timer
loginctl enable-linger "$USER"
systemctl --user list-timers
journalctl --user -u mysql-backup.service -f
```

Alternatif cron:

```cron
0 */2 * * * cd /path/mysql-backup-script && /home/bagus/.bun/bin/bun src/index.ts >> backup.log 2>&1
```

## Phase 9 - Testing & Verifikasi

Unit test tanpa MySQL nyata:

- Parsing config (wajib/opsional, validasi angka, boolean).
- Pembuatan/escaping `defaults-extra-file`, permission 0600, cleanup.
- Pipeline dump memakai fake `mysqldump` (sukses, exit non-zero, hang -> timeout,
  stderr error).
- Verifikasi gzip: file valid, file terpotong, marker `-- Dump completed` hilang.
- Retensi: keep 0/1/24, urutan timestamp.
- Notifikasi (embed).

Verifikasi manual:

1. `bun run typecheck && bun test`.
2. `bun run start -- --dry-run` -> preflight OK, tidak ada perubahan.
3. Backup DB kecil, cek:
   - File muncul di folder Drive database yang benar (size + md5 cocok).
   - File lokal terhapus.
   - Retensi jalan.
   - Notifikasi Discord masuk.
4. Restore test: `gunzip -c <file>.sql.gz | mysql <db_scratch>`.
5. Simulasi gagal: password salah, DB tidak ada, dump diputus, token Google
   invalid, kuota Drive penuh, disk penuh.
6. `systemctl --user start mysql-backup.service` lalu cek journal.

Kriteria sukses:

- Backup tiap 2 jam berjalan tanpa interaksi.
- Drive menyimpan maksimal 24 backup.
- Tidak ada file sementara/lokal tertinggal setelah sukses.
- Tidak ada arsip terpotong yang terunggah (verifikasi gzip + marker).
- Kegagalan terlihat lewat notifikasi Discord dan exit code.

## Risiko & Mitigasi

| Risiko                                               | Mitigasi                                                              |
| ---------------------------------------------------- | --------------------------------------------------------------------- |
| MyISAM tidak konsisten dengan `--single-transaction` | Dokumentasikan; `MYSQLDUMP_EXTRA_ARGS=--lock-tables` bila perlu       |
| Dump besar menghabiskan disk                         | Preflight free-space + timeout + hapus `.part` saat gagal             |
| Password bocor                                       | Temp file 0600, tanpa argv, cleanup `finally`                         |
| Dump terpotong tetap terunggah                       | Verifikasi gzip + marker `-- Dump completed` sebelum upload           |
| Versi client/server tidak cocok                      | Deteksi & log versi; `MYSQLDUMP_BIN=mariadb-dump` bisa dipilih        |
| `--routines`/definer gagal                           | Tidak dipakai default; aktifkan via `MYSQLDUMP_EXTRA_ARGS` bila perlu |
| Overlap run (cron ganda)                             | Lockfile + exit 7                                                     |
| Retensi menghapus terlalu banyak                     | Hanya setelah upload terverifikasi; count-based                       |
| Refresh token expired 7 hari (consent Testing)       | Reuse token existing; jika expired jalankan `bun run auth`            |
| Kuota Drive habis                                    | `403 storageQuotaExceeded` -> gagal tanpa menghapus sumber            |
| API rate limit                                       | Retry backoff, hormati `Retry-After`                                  |
| Data loss                                            | Urutan hapus selalu setelah verifikasi upload                         |

## Estimasi

±500-650 LOC (termasuk copy modul Drive/lock/logger) + test.
Pengerjaan bertahap Phase 1 -> 9.
