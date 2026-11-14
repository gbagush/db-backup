import { open, stat } from "node:fs/promises";
import path from "node:path";
import { AuthExpiredError, QuotaExceededError, toErrorMessage, UploadError } from "../errors.js";
import { formatBytes, type Logger } from "../logger.js";
import type { DriveApi, DriveFile } from "./api.js";

export interface UploadOptions {
  api: DriveApi;
  logger: Logger;
  filePath: string;
  fileName: string;
  folderId: string;
  chunkSize: number;
  mimeType?: string;
  maxRetries?: number;
  onProgress?: (percent: number, uploaded: number, total: number) => void;
}

export interface UploadResult {
  id: string;
  name: string;
  size: number;
  md5Checksum?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRangeHeader(value: string | null): number | null {
  if (!value) return null;
  const match = /bytes=(\d+)-(\d+)/.exec(value);
  if (!match) return null;
  const end = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isFinite(end)) return null;
  return end + 1;
}

export function computeChunkRange(
  offset: number,
  total: number,
  chunkSize: number,
): { start: number; end: number; length: number } {
  if (offset >= total) {
    throw new RangeError(`Offset ${offset} is beyond total size ${total}`);
  }
  const start = offset;
  const end = Math.min(offset + chunkSize, total) - 1;
  return { start, end, length: end - start + 1 };
}

export async function uploadFileResumable(options: UploadOptions): Promise<UploadResult> {
  const {
    api,
    logger,
    filePath,
    fileName,
    folderId,
    chunkSize,
    mimeType = "application/gzip",
    maxRetries = 5,
    onProgress,
  } = options;

  const info = await stat(filePath);
  const total = info.size;
  if (total <= 0) {
    throw new UploadError(`Refusing to upload empty file ${filePath}`);
  }

  const sessionUri = await initiateSession(api, logger, {
    fileName,
    folderId,
    total,
    mimeType,
  });

  const handle = await open(filePath, "r");
  const buffer = Buffer.alloc(Math.min(chunkSize, total));
  let offset = 0;
  let lastReported = -1;

  try {
    while (offset < total) {
      const { start, end, length } = computeChunkRange(offset, total, chunkSize);
      const read = await handle.read(buffer, 0, length, start);
      if (read.bytesRead !== length) {
        throw new UploadError(
          `Short read at offset ${start}: expected ${length} bytes, got ${read.bytesRead}`,
        );
      }
      const body = buffer.subarray(0, length);

      const result = await putChunk(api, logger, {
        sessionUri,
        start,
        end,
        total,
        body,
        maxRetries,
      });

      if (result.complete) {
        const file = result.file;
        if (file.size !== undefined && Number(file.size) !== total) {
          throw new UploadError(
            `Drive reported size ${file.size} but local file is ${total} bytes`,
          );
        }
        logger.info("Upload complete", {
          name: file.name,
          id: file.id,
          size: total,
          md5: file.md5Checksum,
        });
        return {
          id: file.id,
          name: file.name,
          size: Number(file.size ?? total),
          md5Checksum: file.md5Checksum,
        };
      }

      offset = result.nextOffset;

      if (onProgress) {
        const percent = Math.floor((offset / total) * 100);
        if (percent >= lastReported + 5 || percent === 100) {
          lastReported = percent;
          onProgress(percent, offset, total);
        }
      }

      logger.debug("Uploaded chunk", {
        start,
        end,
        total,
        percent: Number(((offset / total) * 100).toFixed(1)),
        chunk: formatBytes(length),
      });
    }
  } finally {
    await handle.close();
  }

  throw new UploadError(`Upload finished without completion response for ${path.basename(filePath)}`);
}

async function initiateSession(
  api: DriveApi,
  logger: Logger,
  args: { fileName: string; folderId: string; total: number; mimeType: string },
): Promise<string> {
  let lastError: unknown;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1));
    const token = await api.getToken();
    const url = `${api.getUploadEndpoint()}?uploadType=resumable&supportsAllDrives=true&fields=${encodeURIComponent(
      "id,name,size,md5Checksum",
    )}`;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": args.mimeType,
          "X-Upload-Content-Length": String(args.total),
        },
        body: JSON.stringify({
          name: args.fileName,
          parents: [args.folderId],
          mimeType: args.mimeType,
        }),
        signal: AbortSignal.timeout(120_000),
        proxy: false,
      });

      if (response.status === 401) {
        throw new AuthExpiredError("Drive rejected access token while starting upload");
      }

      if (!response.ok) {
        const text = await response.text();
        throw new UploadError(
          `Failed to start resumable upload (${response.status}): ${text.slice(0, 500)}`,
        );
      }

      const location = response.headers.get("location");
      if (!location) {
        throw new UploadError("Drive did not return a resumable upload session URI");
      }

      logger.debug("Resumable upload session started", { size: args.total });
      return location;
    } catch (error) {
      if (error instanceof AuthExpiredError || error instanceof UploadError) {
        if (attempt >= 3) throw error;
        lastError = error;
        continue;
      }
      lastError = error;
      if (attempt >= 3) break;
    }
  }

  throw new UploadError(`Failed to start upload session: ${toErrorMessage(lastError)}`, {
    cause: lastError,
  });
}

interface ChunkArgs {
  sessionUri: string;
  start: number;
  end: number;
  total: number;
  body: Buffer;
  maxRetries: number;
}

type ChunkResult =
  | { complete: true; file: DriveFile }
  | { complete: false; nextOffset: number };

async function putChunk(api: DriveApi, logger: Logger, args: ChunkArgs): Promise<ChunkResult> {
  const { sessionUri, start, end, total, body, maxRetries } = args;
  let attempt = 0;
  let currentStart = start;

  for (;;) {
    if (currentStart > end) {
      return { complete: false, nextOffset: currentStart };
    }
    attempt += 1;
    const sliceFrom = Math.max(0, currentStart - start);
    const payload = sliceFrom > 0 ? body.subarray(sliceFrom) : body;
    if (payload.length === 0) {
      throw new UploadError(`No payload left to upload at offset ${currentStart}/${total}`);
    }
    const payloadEnd = currentStart + payload.length - 1;
    const token = await api.getToken();

    try {
      const response = await fetch(sessionUri, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/gzip",
          "Content-Length": String(payload.length),
          "Content-Range": `bytes ${currentStart}-${payloadEnd}/${total}`,
        },
        body: payload,
        signal: AbortSignal.timeout(30 * 60_000),
        proxy: false,
      });

      if (response.status === 308) {
        const next = parseRangeHeader(response.headers.get("range"));
        if (next === null) {
          const resolved = await queryStatus(api, logger, sessionUri, total);
          if (resolved !== null) return { complete: false, nextOffset: resolved };
          throw new UploadError("Drive returned 308 without a Range header and status is unknown");
        }
        return { complete: false, nextOffset: next };
      }

      if (response.status === 200 || response.status === 201) {
        const text = await response.text();
        const file = (text ? JSON.parse(text) : {}) as DriveFile;
        if (!file.id) {
          throw new UploadError("Drive completed upload without returning a file id");
        }
        return { complete: true, file };
      }

      if (response.status === 401) {
        throw new AuthExpiredError("Drive rejected access token during upload");
      }

      if (response.status === 403 || response.status === 404 || response.status === 400) {
        const errText = await response.text();
        if (/storageQuotaExceeded|quotaExceeded/i.test(errText)) {
          throw new QuotaExceededError(`Google Drive quota exceeded during upload: ${errText.slice(0, 300)}`);
        }
        throw new UploadError(
          `Upload chunk rejected (${response.status}): ${errText.slice(0, 500)}`,
        );
      }

      throw new UploadError(
        `Upload chunk failed with HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`,
      );
    } catch (error) {
      if (error instanceof AuthExpiredError || error instanceof QuotaExceededError) throw error;

      const retryable =
        !(error instanceof UploadError) ||
        /retryable|failed with HTTP (429|5\d\d)|fetch failed|ECONNRESET|ETIMEDOUT|socket hang up/i.test(
          error.message,
        );

      if (!retryable || attempt > maxRetries) throw error;

      const delay = Math.min(2000 * 2 ** (attempt - 1), 30_000);
      logger.warn("Retrying upload chunk", {
        start: currentStart,
        attempt,
        delayMs: delay,
        error: toErrorMessage(error),
      });
      await sleep(delay);

      const status = await queryStatus(api, logger, sessionUri, total);
      if (status !== null) {
        if (status >= total) {
          const file = await finalizeStatus(api, logger, sessionUri, total);
          return { complete: true, file };
        }
        return { complete: false, nextOffset: status };
      }
    }
  }
}

async function queryStatus(
  api: DriveApi,
  logger: Logger,
  sessionUri: string,
  total: number,
): Promise<number | null> {
  try {
    const token = await api.getToken();
    const response = await fetch(sessionUri, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Length": "0",
        "Content-Range": `bytes */${total}`,
      },
      signal: AbortSignal.timeout(60_000),
      proxy: false,
    });

    if (response.status === 308) {
      return parseRangeHeader(response.headers.get("range")) ?? 0;
    }
    if (response.status === 200 || response.status === 201) {
      return total;
    }
    logger.warn("Unexpected status while resuming upload", { status: response.status });
    return null;
  } catch (error) {
    logger.warn("Failed to query upload status", { error: toErrorMessage(error) });
    return null;
  }
}

async function finalizeStatus(
  api: DriveApi,
  logger: Logger,
  sessionUri: string,
  total: number,
): Promise<DriveFile> {
  const token = await api.getToken();
  const response = await fetch(sessionUri, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Length": "0",
      "Content-Range": `bytes */${total}`,
    },
    signal: AbortSignal.timeout(60_000),
    proxy: false,
  });
  if (response.status !== 200 && response.status !== 201) {
    throw new UploadError(`Failed to finalize upload (HTTP ${response.status})`);
  }
  const file = (await response.json()) as DriveFile;
  logger.info("Upload finalized after resume", { id: file.id });
  return file;
}

