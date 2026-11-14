import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { createLogger } from "../src/logger.js";
import { cleanupLocalDirectory, freeDiskMb } from "../src/run.js";

const logger = createLogger("error");

async function withTempDir<T>(fn: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(path.join(tmpdir(), "run-test-"));
  try {
    return await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("cleanupLocalDirectory removes .part files and old dumps only", async () => {
  await withTempDir(async (directory) => {
    await mkdir(path.join(directory, "nested"), { recursive: true });

    const partial = path.join(directory, "db.sql.gz.part");
    const old = path.join(directory, "db-old.sql.gz");
    const fresh = path.join(directory, "db-new.sql.gz");
    const unrelated = path.join(directory, "notes.txt");

    await writeFile(partial, "partial");
    await writeFile(old, "old");
    await writeFile(fresh, "fresh");
    await writeFile(unrelated, "notes");

    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000);
    await utimes(old, twoDaysAgo, twoDaysAgo);

    await cleanupLocalDirectory(directory, 24, logger);

    const files = new Set(await readdir(directory));
    assert.ok(!files.has("db.sql.gz.part"));
    assert.ok(!files.has("db-old.sql.gz"));
    assert.ok(files.has("db-new.sql.gz"));
    assert.ok(files.has("notes.txt"));
    assert.ok(files.has("nested"));
  });
});

test("cleanupLocalDirectory with keepHours=0 only removes .part files", async () => {
  await withTempDir(async (directory) => {
    const partial = path.join(directory, "db.sql.gz.part");
    const old = path.join(directory, "db-old.sql.gz");
    await writeFile(partial, "partial");
    await writeFile(old, "old");

    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000);
    await utimes(old, twoDaysAgo, twoDaysAgo);

    await cleanupLocalDirectory(directory, 0, logger);

    const files = new Set(await readdir(directory));
    assert.ok(!files.has("db.sql.gz.part"));
    assert.ok(files.has("db-old.sql.gz"));
  });
});

test("freeDiskMb reports a positive amount for an existing directory", async () => {
  await withTempDir(async (directory) => {
    const free = await freeDiskMb(directory);
    assert.ok(free > 0);
  });
});
