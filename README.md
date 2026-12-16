# MySQL Auto Backup

Dumps one MySQL/MariaDB database with `mysqldump`/`mariadb-dump`, compresses it
with gzip, saves it permanently on local disk and/or uploads it to Google Drive
with the resumable API, verifies the result, and prunes old archives per target.

Pipeline: **dump -> gzip -> verify gzip + completion marker -> save local
(optional) -> upload Drive (optional) -> verify size/MD5 -> prune each target ->
notify Discord**.

Storage destinations are controlled by `STORAGE_TARGETS`, a comma-separated
list of `local` and `gdrive` (default `gdrive`). The old
`STORAGE_TARGET=gdrive|local|both` is accepted as a legacy alias.

See [PLAN.md](./PLAN.md) for the design.

## Requirements

- Bun 1.3+ (runs TypeScript directly, no build step)
- `mysqldump` or `mariadb-dump`, plus `mysql` or `mariadb` for preflight
- Database credentials from Pterodactyl (**server -> Databases**)
- Google OAuth credentials with the Google Drive API enabled, only when
  `STORAGE_TARGETS` includes `gdrive` (reuse `../backup-script/.env`)

No rclone and no proxy are needed. MySQL connects directly; Drive uses the
bundled REST upload module.

## Setup

1. Install dependencies:

   ```bash
   bun install
   ```

2. Create the environment file and fill in the database credentials from the
   Pterodactyl panel:

   ```bash
   cp .env.example .env
   chmod 600 .env
   ```

   Required fields:

   ```env
   MYSQL_HOST=127.0.0.1
   MYSQL_PORT=3306
   MYSQL_DATABASE=server_db
   MYSQL_USER=server_user
   MYSQL_PASSWORD=...
   ```

   Make sure the database's **Allow from** setting accepts this machine's IP
   (or `%`). The Pterodactyl database user already has full privileges on its
   own database.

3. Reuse the Google and Discord credentials:

   ```bash
   # Copy these keys from ../backup-script/.env:
   # GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN,
   # DISCORD_WEBHOOK_URL
   ```

   If the refresh token is missing or expired, run:

   ```bash
   bun run auth
   ```

4. Validate connectivity without writing or deleting anything:

   ```bash
   bun run start -- --dry-run
   ```

   In dry-run mode, missing Google credentials only produce a warning when
   `gdrive` is enabled; MySQL, disk, and local directory checks still run.

## Usage

```bash
bun run start                  # full backup
bun run start -- --dry-run     # preflight only
bun run start -- --keep-local  # keep staged .sql.gz when local is not a target
bun run start -- --help
```

`MYSQL_BIN` and `MYSQLDUMP_BIN` are optional. When empty, the script prefers
`mariadb-dump`/`mariadb` and falls back to `mysqldump`/`mysql`. Set them
explicitly if the host has multiple client versions.

`MYSQLDUMP_EXTRA_ARGS` is split on whitespace. By default `--routines` and
`--events` are not enabled, because they can fail on privilege/definer issues.
Enable them explicitly if needed:

```env
MYSQLDUMP_EXTRA_ARGS=--routines --events
```

To skip tables entirely (structure and data), list them comma-separated. The
configured database prefix is added automatically:

```env
MYSQL_EXCLUDE_TABLES=logs,player_cache,audit_trail
```

Only plain table names are accepted (letters, digits, `_`, `$`); wildcards are
not supported. Each entry becomes `--ignore-table=<MYSQL_DATABASE>.<table>`.

## Storage targets

```env
STORAGE_TARGETS=local,gdrive    # any combination of local, gdrive
```

Targets run independently. If one target fails, copies already saved to the
other target stay intact and the run exits as failure.

### Local storage

Include `local` in `STORAGE_TARGETS` to keep archives on disk. Local-only mode
needs no Google credentials.

```env
STORAGE_TARGETS=local
LOCAL_BACKUP_DIR=./backups      # permanent local prefix (absolute or relative)
LOCAL_RETENTION=30              # keep the newest N archives per database
LOCAL_KEEP_FAILED_HOURS=24      # cleanup for failed/staged files
```

The dump is written to `$LOCAL_BACKUP_DIR/.staging/<database>/`, verified, then
moved to its permanent location:

```
$LOCAL_BACKUP_DIR/<database>/<database>-YYYY-MM-DD_HH-mm-ss.sql.gz
```

After saving, only the newest `LOCAL_RETENTION` archives in that database folder
(`*.sql.gz`) are kept. Staging files and `.part` files are ignored by retention
and cleaned up after `LOCAL_KEEP_FAILED_HOURS`. When `local` is not a target,
successful uploads remove the staged dump unless `--keep-local` is set.

### Google Drive

```env
STORAGE_TARGETS=gdrive
DRIVE_RETENTION=24
```

Drive path: `<GDRIVE_BASE_FOLDER>/<database>/<same file name>`. Default retention
is the newest 24 files per database folder.

## Restore

The dump uses `--databases`, so it contains `CREATE DATABASE` and `USE`
statements:

```bash
gunzip -c backups/server_db-2026-11-14_13-42-43.sql.gz | mariadb -u root -p
```

Or restore into a scratch database by editing the `CREATE DATABASE`/`USE`
lines:

```bash
gunzip -c backups/server_db-2026-11-14_13-42-43.sql.gz \
  | sed 's/`server_db`/`db_scratch`/g' \
  | mariadb -u root -p
```

## Discord notifications

When `DISCORD_WEBHOOK_URL` is set, one message per run is posted and edited in
place:

- **Backup Dimulai** while the run starts
- progress phases for database check, dump, verify, and upload
- **Backup Selesai** with file name, size, dump/upload/total durations,
  local/Drive path, and deleted retention counts
- **Backup Gagal** with the failing phase, error, and a suggested next step

Relevant settings:

```env
DISCORD_NOTIFY_ON=always          # always | failure
DISCORD_FOOTER=GaprokUtils
DISCORD_PROGRESS=true
DISCORD_PROGRESS_INTERVAL_MS=5000
```

Preview the embeds without sending:

```bash
bun run notify:test
bun run notify:test -- --send
```

Notification failures never change the backup exit code.

## Scheduling

The bundled systemd user timer runs every 2 hours.

```bash
mkdir -p ~/.config/systemd/user
cp deploy/mysql-backup.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now mysql-backup.timer
loginctl enable-linger "$USER"
systemctl --user list-timers
journalctl --user -u mysql-backup.service -f
```

Cron alternative:

```cron
0 */2 * * * cd /home/bagus/Projects/mc-server/db-backup && /home/bagus/.bun/bin/bun src/index.ts >> backup.log 2>&1
```

## Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | Success |
| 1 | Configuration or preflight error |
| 2 | MySQL connection/dump error |
| 3 | Dump verification error |
| 4 | Google Drive auth/upload error |
| 5 | Local storage (move/retention) error |
| 7 | Another run holds the lock |
| 130 | Cancelled by signal |

## Notes

- Credentials are written to a temporary `client.cnf` with mode `0600` and are
  never passed on the command line. The file is removed even on failure.
- `--defaults-extra-file` is always the first argument to MySQL tools.
- The gzip stream is fully decompressed before upload to catch truncation, then
  the `-- Dump completed` marker is checked. Set `VERIFY_GZIP=false` only for
  very large databases where the extra read is unacceptable.
- Upload verification compares the Drive-reported size and MD5 against the
  local gzip file. Staged files are never deleted before upload verification.
- With `local,gdrive`, a failed upload leaves the permanent local archive in
  place; the run still reports failure so the issue is visible.
- `--single-transaction` keeps InnoDB tables consistent. MyISAM tables may need
  `MYSQLDUMP_EXTRA_ARGS=--lock-tables`.
- `DRIVE_RETENTION` and `LOCAL_RETENTION` are count-based per database folder.
  Local retention runs after the dump is saved; Drive retention runs after a
  verified upload.
- The OAuth scope is `drive.file`; folders created by another app may not be
  visible unless they were created by this OAuth client.
