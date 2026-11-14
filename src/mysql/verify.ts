import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { DumpVerifyError } from "../errors.js";
import { formatBytes, type Logger } from "../logger.js";

const TAIL_BYTES = 8 * 1024;
const COMPLETION_MARKERS = ["-- Dump completed"];

export interface VerifyOptions {
  filePath: string;
  logger: Logger;
  verifyGzip?: boolean;
  expectedBytes?: number;
}

export interface VerifyResult {
  bytes: number;
  md5: string;
  sha256: string;
  markerFound: boolean;
}

export function findCompletionMarker(tail: string): boolean {
  return COMPLETION_MARKERS.some((marker) => tail.includes(marker));
}

function createSink(): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
}

export async function verifyDump(options: VerifyOptions): Promise<VerifyResult> {
  const { filePath, logger, verifyGzip = true, expectedBytes } = options;

  const info = await stat(filePath).catch(() => null);
  if (!info || !info.isFile()) {
    throw new DumpVerifyError(`Dump file is missing: ${filePath}`);
  }
  if (info.size <= 0) {
    throw new DumpVerifyError(`Dump file is empty: ${filePath}`);
  }
  if (expectedBytes !== undefined && info.size !== expectedBytes) {
    throw new DumpVerifyError(
      `Dump size mismatch: expected ${expectedBytes} bytes, found ${info.size}`,
    );
  }

  const md5 = createHash("md5");
  const sha256 = createHash("sha256");
  const hasher = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      md5.update(chunk);
      sha256.update(chunk);
      callback(null, chunk);
    },
  });

  let tail = "";
  if (verifyGzip) {
    const tailCollector = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        tail = `${tail}${chunk.toString("latin1")}`.slice(-TAIL_BYTES);
        callback(null, chunk);
      },
    });

    try {
      await pipeline(
        createReadStream(filePath),
        hasher,
        createGunzip(),
        tailCollector,
        createSink(),
      );
    } catch (error) {
      throw new DumpVerifyError(
        `Dump gzip stream is corrupt or truncated: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    if (!findCompletionMarker(tail)) {
      throw new DumpVerifyError(
        "Dump is incomplete: missing `-- Dump completed` marker at the end of the stream",
      );
    }
  } else {
    await pipeline(createReadStream(filePath), hasher, createSink());
  }

  const result: VerifyResult = {
    bytes: info.size,
    md5: md5.digest("hex"),
    sha256: sha256.digest("hex"),
    markerFound: verifyGzip,
  };

  logger.info("Dump verified", {
    file: filePath,
    size: formatBytes(info.size),
    gzipChecked: verifyGzip,
    markerFound: result.markerFound,
  });

  return result;
}

export async function removePartial(filePath: string): Promise<void> {
  await rm(filePath, { force: true }).catch(() => undefined);
}
