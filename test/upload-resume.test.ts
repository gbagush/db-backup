import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll as after, beforeAll as before, test } from "bun:test";
import { uploadFileResumable } from "../src/gdrive/upload.js";
import type { DriveApi } from "../src/gdrive/api.js";
import { createLogger } from "../src/logger.js";

const logger = createLogger("error");
const TOTAL = 1000;
const CHUNK = 256;
const payload = Buffer.alloc(TOTAL);
for (let index = 0; index < TOTAL; index += 1) payload[index] = index % 251;

let directory = "";
let filePath = "";
let server: ReturnType<typeof createServer>;
let baseUrl = "";
let received = Buffer.alloc(0);
let failedOnce = false;
let chunkRequests = 0;

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function respondJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  response.end(text);
}

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "upload-test-"));
  filePath = path.join(directory, "backup.tar.gz");
  await writeFile(filePath, payload);

  server = createServer(async (request, response) => {
    if (request.method === "POST" && request.url?.startsWith("/upload")) {
      await readBody(request);
      response.writeHead(200, { Location: `${baseUrl}/session` });
      response.end();
      return;
    }

    if (request.method === "PUT" && request.url === "/session") {
      const range = String(request.headers["content-range"] ?? "");
      chunkRequests += 1;

      if (range.startsWith("bytes */")) {
        const last = received.length - 1;
        if (last < 0) {
          response.writeHead(308, { Range: "bytes=0-0" });
          response.end();
        } else {
          response.writeHead(308, { Range: `bytes=0-${last}` });
          response.end();
        }
        return;
      }

      if (!failedOnce && received.length >= CHUNK) {
        failedOnce = true;
        await readBody(request);
        response.writeHead(500);
        response.end("temporary");
        return;
      }

      const match = /bytes (\d+)-(\d+)\/(\d+)/.exec(range);
      assert.ok(match, `unexpected range header: ${range}`);
      const start = Number(match[1]);
      const body = await readBody(request);
      assert.equal(start, received.length, "chunks must arrive in order");
      received = Buffer.concat([received, body]);

      if (received.length >= TOTAL) {
        respondJson(response, 200, {
          id: "file-1",
          name: "backup.tar.gz",
          size: String(TOTAL),
          md5Checksum: createHash("md5").update(received).digest("hex"),
        });
      } else {
        response.writeHead(308, { Range: `bytes=0-${received.length - 1}` });
        response.end();
      }
      return;
    }

    response.writeHead(404);
    response.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to bind test server");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(directory, { recursive: true, force: true });
});

test("resumable upload sends all bytes and survives a failed chunk", async () => {
  const api = {
    getUploadEndpoint: () => `${baseUrl}/upload`,
    getToken: async () => "token",
  } as unknown as DriveApi;

  const result = await uploadFileResumable({
    api,
    logger,
    filePath,
    fileName: "backup.tar.gz",
    folderId: "folder",
    chunkSize: CHUNK,
  });

  assert.equal(result.id, "file-1");
  assert.equal(result.size, TOTAL);
  assert.equal(received.length, TOTAL);
  assert.deepEqual(received, payload);
  assert.equal(failedOnce, true, "test should exercise a failed chunk");
  assert.ok(chunkRequests > 4);
});
