import assert from "node:assert/strict";
import { test } from "bun:test";
import { computeChunkRange } from "../src/gdrive/upload.js";

test("computeChunkRange returns a full chunk", () => {
  assert.deepEqual(computeChunkRange(0, 1000, 256), { start: 0, end: 255, length: 256 });
});

test("computeChunkRange clamps the final chunk", () => {
  assert.deepEqual(computeChunkRange(768, 1000, 256), { start: 768, end: 999, length: 232 });
});

test("computeChunkRange handles offset at last byte", () => {
  assert.deepEqual(computeChunkRange(999, 1000, 256), { start: 999, end: 999, length: 1 });
});

test("computeChunkRange rejects offsets beyond the file size", () => {
  assert.throws(() => computeChunkRange(1000, 1000, 256), RangeError);
});
