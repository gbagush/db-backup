import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { parseConfig } from "../src/config.js";
import { CancelledError, DumpTimeoutError, MySqlError } from "../src/errors.js";
import { createLogger } from "../src/logger.js";
import { buildDumpArgs, runDump } from "../src/mysql/dump.js";

const logger = createLogger("error");
const baseEnv = {
  MYSQL_HOST: "127.0.0.1",
  MYSQL_DATABASE: "server_db",
  MYSQL_USER: "server_user",
  MYSQL_BIN: "mariadb",
  MYSQLDUMP_BIN: "mariadb-dump",
} satisfies NodeJS.ProcessEnv;

async function makeScript(directory: string, name: string, body: string): Promise<string> {
  const file = path.join(directory, name);
  await writeFile(file, body, { mode: 0o755 });
  return file;
}

async function withTempDir<T>(fn: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(path.join(tmpdir(), "dump-test-"));
  try {
    return await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("buildDumpArgs puts defaults-extra-file first and appends extra args", () => {
  const config = parseConfig(
    {
      ...baseEnv,
      MYSQLDUMP_EXTRA_ARGS: "--routines --events",
      MYSQL_EXCLUDE_TABLES: "logs,player_cache",
      DUMP_TIMEOUT_MS: "1234",
    },
    { dryRun: true },
  );
  const args = buildDumpArgs("/tmp/client.cnf", config);

  assert.equal(args[0], "--defaults-extra-file=/tmp/client.cnf");
  assert.ok(args.includes("--single-transaction"));
  assert.ok(args.includes("--quick"));
  assert.ok(args.includes("--hex-blob"));
  assert.ok(args.includes("--no-tablespaces"));
  assert.ok(args.includes("--ignore-table=server_db.logs"));
  assert.ok(args.includes("--ignore-table=server_db.player_cache"));
  assert.equal(args.filter((arg) => arg === "--ignore-table=server_db.logs").length, 1);
  const databaseIndex = args.indexOf("--databases");
  assert.equal(args[databaseIndex + 1], "server_db");
  assert.ok(databaseIndex < args.indexOf("--ignore-table=server_db.logs"));
  assert.equal(args[args.length - 2], "--routines");
  assert.equal(args[args.length - 1], "--events");
});

test("runDump streams a gzip file, hashes it, and returns metadata", async () => {
  await withTempDir(async (directory) => {
    const script = await makeScript(
      directory,
      "mysqldump-ok.sh",
      "#!/bin/sh\nprintf '%s\\n' '-- MySQL dump' 'CREATE TABLE t (a int);' '-- Dump completed on 2026-01-01'\n",
    );
    const config = parseConfig(
      { ...baseEnv, MYSQLDUMP_BIN: script },
      { dryRun: true },
    );
    const output = path.join(directory, "backup.sql.gz");

    const result = await runDump({
      config,
      credentialsPath: "/tmp/unused.cnf",
      outputPath: output,
      logger,
    });

    assert.equal(result.partPath, `${output}.part`);
    assert.equal(result.bytes, (await stat(result.partPath)).size);
    const compressed = await readFile(result.partPath);
    assert.equal(result.bytes, compressed.length);
    assert.equal(result.md5, createHash("md5").update(compressed).digest("hex"));
    assert.equal(result.sha256, createHash("sha256").update(compressed).digest("hex"));
    assert.match(gunzipSync(compressed).toString("utf8"), /-- Dump completed/);
  });
});

test("runDump fails and removes .part when mysqldump exits non-zero", async () => {
  await withTempDir(async (directory) => {
    const script = await makeScript(
      directory,
      "mysqldump-fail.sh",
      "#!/bin/sh\nprintf 'Access denied for user' >&2\nexit 2\n",
    );
    const config = parseConfig({ ...baseEnv, MYSQLDUMP_BIN: script }, { dryRun: true });
    const output = path.join(directory, "backup.sql.gz");

    await assert.rejects(
      runDump({
        config,
        credentialsPath: "/tmp/unused.cnf",
        outputPath: output,
        logger,
      }),
      (error: unknown) => error instanceof MySqlError && /Access denied/.test(error.message),
    );

    await assert.rejects(stat(`${output}.part`));
  });
});

test("runDump times out and removes .part", async () => {
  await withTempDir(async (directory) => {
    const script = await makeScript(directory, "mysqldump-hang.sh", "#!/bin/sh\nexec sleep 30\n");
    const config = parseConfig(
      { ...baseEnv, MYSQLDUMP_BIN: script, DUMP_TIMEOUT_MS: "300" },
      { dryRun: true },
    );
    const output = path.join(directory, "backup.sql.gz");

    await assert.rejects(
      runDump({
        config,
        credentialsPath: "/tmp/unused.cnf",
        outputPath: output,
        logger,
      }),
      DumpTimeoutError,
    );

    await assert.rejects(stat(`${output}.part`));
  });
});

test("runDump reports a missing dump binary", async () => {
  await withTempDir(async (directory) => {
    const config = parseConfig(
      { ...baseEnv, MYSQLDUMP_BIN: path.join(directory, "does-not-exist") },
      { dryRun: true },
    );
    const output = path.join(directory, "backup.sql.gz");

    await assert.rejects(
      runDump({
        config,
        credentialsPath: "/tmp/unused.cnf",
        outputPath: output,
        logger,
      }),
      (error: unknown) => error instanceof MySqlError && /Failed to start/.test(error.message),
    );

    await assert.rejects(stat(`${output}.part`));
  });
});

test("runDump aborts when the signal is cancelled", async () => {
  await withTempDir(async (directory) => {
    const script = await makeScript(directory, "mysqldump-hang.sh", "#!/bin/sh\nexec sleep 30\n");
    const config = parseConfig({ ...baseEnv, MYSQLDUMP_BIN: script }, { dryRun: true });
    const output = path.join(directory, "backup.sql.gz");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);

    await assert.rejects(
      runDump({
        config,
        credentialsPath: "/tmp/unused.cnf",
        outputPath: output,
        logger,
        signal: controller.signal,
      }),
      CancelledError,
    );

    await assert.rejects(stat(`${output}.part`));
  });
});
