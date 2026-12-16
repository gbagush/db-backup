import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  buildDumpName,
  parseConfig,
  parseExtraArgs,
  parseStorageTargets,
  parseTableList,
  sanitizeName,
} from "../src/config.js";
import { ConfigError } from "../src/errors.js";
import { resolveClientBinary, resolveDumpBinary } from "../src/mysql/binaries.js";

const baseEnv = {
  MYSQL_HOST: "127.0.0.1",
  MYSQL_DATABASE: "server_db",
  MYSQL_USER: "server_user",
  MYSQL_BIN: "mariadb",
  MYSQLDUMP_BIN: "mariadb-dump",
} satisfies NodeJS.ProcessEnv;

const googleEnv = {
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
  GOOGLE_REFRESH_TOKEN: "refresh-token",
} satisfies NodeJS.ProcessEnv;

test("parseConfig applies defaults", () => {
  const config = parseConfig({ ...baseEnv }, { dryRun: true });
  assert.equal(config.mysql.port, 3306);
  assert.equal(config.mysql.clientBinary, "mariadb");
  assert.equal(config.mysql.dumpBinary, "mariadb-dump");
  assert.equal(config.mysql.gzipLevel, 6);
  assert.equal(config.mysql.verifyGzip, true);
  assert.deepEqual(config.storageTargets, ["gdrive"]);
  assert.equal(config.local.retention, 30);
  assert.equal(config.local.stagingDir, `${config.local.dir}/.staging`);
  assert.equal(config.local.keepFailedHours, 24);
  assert.equal(config.local.minFreeDiskMb, 1024);
  assert.equal(config.drive.baseFolder, "mysql-backups");
  assert.equal(config.drive.retention, 24);
  assert.equal(config.drive.chunkSize, 16 * 1024 * 1024);
  assert.equal(config.discord.notifyOn, "always");
  assert.equal(config.timeZone, "Asia/Jakarta");
  assert.equal(config.dryRun, true);
});

test("parseConfig splits MYSQLDUMP_EXTRA_ARGS", () => {
  const config = parseConfig(
    { ...baseEnv, MYSQLDUMP_EXTRA_ARGS: "  --routines   --events " },
    { dryRun: true },
  );
  assert.deepEqual(config.mysql.extraArgs, ["--routines", "--events"]);
});

test("parseConfig parses and deduplicates MYSQL_EXCLUDE_TABLES", () => {
  const config = parseConfig(
    { ...baseEnv, MYSQL_EXCLUDE_TABLES: "logs, player_cache,,logs, audit_trail " },
    { dryRun: true },
  );
  assert.deepEqual(config.mysql.excludeTables, ["logs", "player_cache", "audit_trail"]);
  assert.deepEqual(parseTableList(""), []);
});

test("parseConfig rejects invalid excluded table names", () => {
  for (const value of ["db.logs", "player cache", "logs`", "tabel-aneh", "a\nb"]) {
    assert.throws(
      () => parseConfig({ ...baseEnv, MYSQL_EXCLUDE_TABLES: value }, { dryRun: true }),
      ConfigError,
    );
  }
});

test("parseConfig rejects invalid numbers and booleans", () => {
  assert.throws(() => parseConfig({ ...baseEnv, MYSQL_PORT: "70000" }, { dryRun: true }), ConfigError);
  assert.throws(() => parseConfig({ ...baseEnv, GZIP_LEVEL: "0" }, { dryRun: true }), ConfigError);
  assert.throws(() => parseConfig({ ...baseEnv, DRIVE_RETENTION: "0" }, { dryRun: true }), ConfigError);
  assert.throws(() => parseConfig({ ...baseEnv, DUMP_TIMEOUT_MS: "0" }, { dryRun: true }), ConfigError);
  assert.throws(() => parseConfig({ ...baseEnv, DRY_RUN: "yes" }, { dryRun: true }), ConfigError);
});

test("parseConfig rejects chunk sizes that are not multiples of 256 KiB", () => {
  assert.throws(
    () => parseConfig({ ...baseEnv, GDRIVE_CHUNK_SIZE: "1000" }, { dryRun: true }),
    ConfigError,
  );
});

test("parseConfig rejects credentials containing newlines", () => {
  assert.throws(
    () => parseConfig({ ...baseEnv, MYSQL_PASSWORD: "line1\nline2" }, { dryRun: true }),
    ConfigError,
  );
  assert.throws(
    () => parseConfig({ ...baseEnv, MYSQL_USER: "user\r" }, { dryRun: true }),
    ConfigError,
  );
  assert.throws(
    () => parseConfig({ ...baseEnv, MYSQL_HOST: "host\n" }, { dryRun: true }),
    ConfigError,
  );
});

test("parseStorageTargets parses, deduplicates, and validates targets", () => {
  assert.deepEqual(parseStorageTargets("local, gdrive,LOCAL"), ["local", "gdrive"]);
  assert.throws(() => parseStorageTargets(""), ConfigError);
  assert.throws(() => parseStorageTargets("s3"), ConfigError);
  assert.throws(
    () => parseConfig({ ...baseEnv, STORAGE_TARGETS: "local,s3" }, { dryRun: true }),
    ConfigError,
  );
});

test("parseConfig supports local-only without Google credentials", () => {
  const config = parseConfig({ ...baseEnv, STORAGE_TARGETS: "local" }, { dryRun: false });
  assert.deepEqual(config.storageTargets, ["local"]);
  assert.equal(config.local.retention, 30);
});

test("parseConfig supports legacy STORAGE_TARGET values", () => {
  assert.deepEqual(
    parseConfig({ ...baseEnv, STORAGE_TARGET: "local" }, { dryRun: true }).storageTargets,
    ["local"],
  );
  assert.deepEqual(
    parseConfig({ ...baseEnv, STORAGE_TARGET: "both" }, { dryRun: true }).storageTargets,
    ["gdrive", "local"],
  );
  assert.throws(
    () => parseConfig({ ...baseEnv, STORAGE_TARGET: "s3" }, { dryRun: true }),
    ConfigError,
  );
});

test("parseConfig rejects invalid local retention", () => {
  assert.throws(
    () => parseConfig({ ...baseEnv, LOCAL_RETENTION: "0" }, { dryRun: true }),
    ConfigError,
  );
});

test("parseConfig requires Google credentials outside dry-run", () => {
  assert.throws(() => parseConfig({ ...baseEnv }, { dryRun: false }), ConfigError);
  assert.throws(() => parseConfig({ ...baseEnv }, { dryRun: false }), ConfigError);

  const config = parseConfig({ ...baseEnv, ...googleEnv }, { dryRun: false });
  assert.equal(config.dryRun, false);
  assert.equal(config.drive.clientId, "client-id");
});

test("parseConfig validates Discord webhook URL", () => {
  assert.throws(
    () => parseConfig({ ...baseEnv, DISCORD_WEBHOOK_URL: "http://example.com" }, { dryRun: true }),
    ConfigError,
  );
  const config = parseConfig(
    { ...baseEnv, DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/token" },
    { dryRun: true },
  );
  assert.equal(config.discord.webhookUrl, "https://discord.com/api/webhooks/1/token");
});

test("binary resolution prefers mariadb and falls back to mysql tools", () => {
  const found = new Set(["mariadb", "mariadb-dump"]);
  const which = (command: string) => (found.has(command) ? `/usr/bin/${command}` : null);

  assert.equal(resolveClientBinary("", which), "/usr/bin/mariadb");
  assert.equal(resolveDumpBinary("", which), "/usr/bin/mariadb-dump");

  const fallback = (command: string) => (command === "mysql" || command === "mysqldump" ? `/usr/bin/${command}` : null);
  assert.equal(resolveClientBinary("", fallback), "/usr/bin/mysql");
  assert.equal(resolveDumpBinary("", fallback), "/usr/bin/mysqldump");
  assert.equal(resolveDumpBinary("/custom/dump", fallback), "/custom/dump");
});

test("buildDumpName sanitizes the database and uses the configured timezone", () => {
  const date = new Date("2026-11-14T06:42:43.000Z");
  assert.equal(
    buildDumpName("server/db name", date, "Asia/Jakarta"),
    "server_db_name-2026-11-14_13-42-43.sql.gz",
  );
  assert.equal(sanitizeName("a b/c"), "a_b_c");
  assert.deepEqual(parseExtraArgs("--routines  --events"), ["--routines", "--events"]);
});
