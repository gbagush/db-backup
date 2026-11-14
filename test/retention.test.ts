import assert from "node:assert/strict";
import { test } from "bun:test";
import type { DriveApi, DriveFile } from "../src/gdrive/api.js";
import { applyRetention, selectExpired } from "../src/gdrive/retention.js";
import { createLogger } from "../src/logger.js";

function file(id: string, createdTime: string): DriveFile {
  return { id, name: `${id}.sql.gz`, createdTime };
}

test("selectExpired keeps the newest N files", () => {
  const files = [
    file("a", "2024-01-01T00:00:00.000Z"),
    file("b", "2024-01-03T00:00:00.000Z"),
    file("c", "2024-01-02T00:00:00.000Z"),
  ];

  assert.deepEqual(
    selectExpired(files, 2).map((item) => item.id),
    ["a"],
  );
});

test("selectExpired returns nothing when keep exceeds file count", () => {
  const files = [file("a", "2024-01-01T00:00:00Z"), file("b", "2024-01-02T00:00:00Z")];
  assert.deepEqual(selectExpired(files, 5), []);
});

test("selectExpired with keep=0 deletes everything", () => {
  const files = [file("a", "2024-01-01T00:00:00Z"), file("b", "2024-01-02T00:00:00Z")];
  assert.equal(selectExpired(files, 0).length, 2);
});

test("selectExpired does not mutate the input array", () => {
  const files = [file("a", "2024-01-01T00:00:00Z"), file("b", "2024-01-03T00:00:00Z")];
  const snapshot = [...files];
  selectExpired(files, 1);
  assert.deepEqual(files, snapshot);
});

test("applyRetention deletes only files beyond the limit", async () => {
  const files: DriveFile[] = Array.from({ length: 25 }, (_, index) =>
    file(String(index), new Date(Date.UTC(2024, 0, index + 1)).toISOString()),
  );
  const deletedIds: string[] = [];
  const api = {
    listFiles: async () => files,
    deleteFile: async (id: string) => {
      deletedIds.push(id);
    },
  } as unknown as DriveApi;

  const result = await applyRetention({
    api,
    logger: createLogger("error"),
    folderId: "folder",
    keep: 20,
  });

  assert.equal(result.total, 25);
  assert.equal(result.deleted.length, 5);
  assert.deepEqual(deletedIds.sort(), ["0", "1", "2", "3", "4"]);
});

test("applyRetention dry-run deletes nothing", async () => {
  const files = Array.from({ length: 5 }, (_, index) =>
    file(String(index), new Date(Date.UTC(2024, 0, index + 1)).toISOString()),
  );
  let deleted = 0;
  const api = {
    listFiles: async () => files,
    deleteFile: async () => {
      deleted += 1;
    },
  } as unknown as DriveApi;

  const result = await applyRetention({
    api,
    logger: createLogger("error"),
    folderId: "folder",
    keep: 2,
    dryRun: true,
  });

  assert.equal(deleted, 0);
  assert.equal(result.deleted.length, 0);
});
