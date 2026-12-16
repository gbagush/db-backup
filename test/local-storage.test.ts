import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";
import {
  applyLocalRetention,
  moveFile,
  selectExpiredLocal,
  type LocalBackupFile,
} from "../src/local-storage.js";
import { createLogger } from "../src/logger.js";

const logger = createLogger("error");

function file(name: string, mtimeMs: number): LocalBackupFile {
  return { name, path: `/tmp/${name}`, mtimeMs, bytes: 1 };
}

test("selectExpiredLocal keeps the newest N files", () => {
  const files = [
    file("a.sql.gz", Date.UTC(2024, 0, 1)),
    file("b.sql.gz", Date.UTC(2024, 0, 3)),
    file("c.sql.gz", Date.UTC(2024, 0, 2)),
  ];

  const expired = selectExpiredLocal(files, 2);
  assert.deepEqual(
    expired.map((item) => item.name),
    ["a.sql.gz"],
  );
});

test("selectExpiredLocal returns nothing when keep exceeds file count", () => {
  const files = [file("a.sql.gz", 1), file("b.sql.gz", 2)];
  assert.deepEqual(selectExpiredLocal(files, 5), []);
});

test("selectExpiredLocal does not mutate the input array", () => {
  const files = [file("a.sql.gz", 1), file("b.sql.gz", 3)];
  const snapshot = [...files];
  selectExpiredLocal(files, 1);
  assert.deepEqual(files, snapshot);
});

test("applyLocalRetention deletes only old .sql.gz files", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "local-retention-"));
  try {
    const entries = [
      ["a.sql.gz", 1],
      ["b.sql.gz", 2],
      ["c.sql.gz", 3],
      ["notes.txt", 4],
      ["x.part", 5],
    ] as const;
    for (const [name, day] of entries) {
      const target = path.join(directory, name);
      await writeFile(target, "x");
      const stamp = new Date(Date.UTC(2024, 0, day));
      await utimes(target, stamp, stamp);
    }

    const result = await applyLocalRetention({ directory, keep: 2, logger });

    assert.equal(result.total, 3);
    assert.deepEqual(
      result.deleted.map((item) => item.name),
      ["a.sql.gz"],
    );
    assert.deepEqual((await readdir(directory)).sort(), [
      "b.sql.gz",
      "c.sql.gz",
      "notes.txt",
      "x.part",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("applyLocalRetention dry-run deletes nothing", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "local-retention-"));
  try {
    for (const name of ["a.sql.gz", "b.sql.gz"]) {
      await writeFile(path.join(directory, name), "x");
    }

    const result = await applyLocalRetention({
      directory,
      keep: 1,
      logger,
      dryRun: true,
    });

    assert.equal(result.deleted.length, 0);
    assert.equal((await readdir(directory)).length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("moveFile moves a file into a newly created destination directory", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "local-move-"));
  try {
    const source = path.join(directory, "backup.sql.gz");
    const destination = path.join(directory, "database", "backup.sql.gz");
    await writeFile(source, "backup-data");

    await moveFile(source, destination);

    assert.equal(await readFile(destination, "utf8"), "backup-data");
    await assert.rejects(readFile(source));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
