import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { gzipSync } from "node:zlib";
import { DumpVerifyError } from "../src/errors.js";
import { createLogger } from "../src/logger.js";
import { findCompletionMarker, verifyDump } from "../src/mysql/verify.js";

const logger = createLogger("error");

async function withTempFile<T>(data: Buffer, fn: (file: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(path.join(tmpdir(), "verify-test-"));
  const file = path.join(directory, "dump.sql.gz");
  await writeFile(file, data);
  try {
    return await fn(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("findCompletionMarker recognizes the dump completion comment", () => {
  assert.equal(findCompletionMarker("-- Dump completed on 2026-01-01"), true);
  assert.equal(findCompletionMarker("no marker here"), false);
});

test("verifyDump accepts a valid gzip with the completion marker", async () => {
  const sql = Buffer.from("CREATE TABLE t (a int);\n-- Dump completed on 2026-01-01 12:00:00\n");
  const compressed = gzipSync(sql);

  await withTempFile(compressed, async (file) => {
    const result = await verifyDump({ filePath: file, logger });
    assert.equal(result.bytes, compressed.length);
    assert.equal(result.md5, createHash("md5").update(compressed).digest("hex"));
    assert.equal(result.sha256, createHash("sha256").update(compressed).digest("hex"));
    assert.equal(result.markerFound, true);
  });
});

test("verifyDump rejects a gzip without the completion marker", async () => {
  const compressed = gzipSync(Buffer.from("CREATE TABLE t (a int);\n"));

  await withTempFile(compressed, async (file) => {
    await assert.rejects(verifyDump({ filePath: file, logger }), DumpVerifyError);
  });
});

test("verifyDump rejects a truncated gzip", async () => {
  const compressed = gzipSync(Buffer.from("CREATE TABLE t (a int);\n-- Dump completed\n"));
  const truncated = compressed.subarray(0, compressed.length - 6);

  await withTempFile(truncated, async (file) => {
    await assert.rejects(verifyDump({ filePath: file, logger }), DumpVerifyError);
  });
});

test("verifyDump can skip gzip verification explicitly", async () => {
  const compressed = gzipSync(Buffer.from("CREATE TABLE t (a int);\n"));

  await withTempFile(compressed, async (file) => {
    const result = await verifyDump({ filePath: file, logger, verifyGzip: false });
    assert.equal(result.markerFound, false);
    assert.equal(result.bytes, compressed.length);
  });
});

test("verifyDump rejects an unexpected byte count", async () => {
  const compressed = gzipSync(Buffer.from("-- Dump completed\n"));

  await withTempFile(compressed, async (file) => {
    await assert.rejects(
      verifyDump({ filePath: file, logger, expectedBytes: compressed.length + 1 }),
      DumpVerifyError,
    );
  });
});
