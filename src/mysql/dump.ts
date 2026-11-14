import { spawn, type ChildProcess } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import type { Config } from "../config.js";
import { CancelledError, DumpTimeoutError, MySqlError } from "../errors.js";
import { formatBytes, type Logger } from "../logger.js";
import { firstLines } from "./process.js";

const STDERR_LIMIT = 64 * 1024;
const PROGRESS_STEP = 100 * 1024 * 1024;
const MIN_DUMP_BYTES = 32;

export interface DumpOptions {
  config: Config;
  credentialsPath: string;
  outputPath: string;
  logger: Logger;
  signal?: AbortSignal;
  onProgress?: (bytes: number) => void;
}

export interface DumpResult {
  filePath: string;
  partPath: string;
  bytes: number;
  md5: string;
  sha256: string;
  durationMs: number;
}

export function buildDumpArgs(credentialsPath: string, config: Config): string[] {
  return [
    `--defaults-extra-file=${credentialsPath}`,
    "--single-transaction",
    "--quick",
    "--default-character-set=utf8mb4",
    "--hex-blob",
    "--no-tablespaces",
    "--databases",
    config.mysql.database,
    ...config.mysql.excludeTables.map(
      (table) => `--ignore-table=${config.mysql.database}.${table}`,
    ),
    ...config.mysql.extraArgs,
  ];
}

interface HasherStreams {
  transform: Transform;
  md5: Hash;
  sha256: Hash;
  bytes: () => number;
}

function createHasher(onProgress?: (bytes: number) => void): HasherStreams {
  const md5 = createHash("md5");
  const sha256 = createHash("sha256");
  let total = 0;
  let lastReported = 0;
  const transform = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      md5.update(chunk);
      sha256.update(chunk);
      total += chunk.length;
      if (onProgress && total - lastReported >= PROGRESS_STEP) {
        lastReported = total;
        onProgress(total);
      }
      callback(null, chunk);
    },
  });
  return { transform, md5, sha256, bytes: () => total };
}

export async function runDump(options: DumpOptions): Promise<DumpResult> {
  const { config, credentialsPath, outputPath, logger, signal, onProgress } = options;
  const startedAt = Date.now();
  const partPath = `${outputPath}.part`;
  const args = buildDumpArgs(credentialsPath, config);

  if (signal?.aborted) throw new CancelledError();

  if (config.mysql.excludeTables.length > 0) {
    logger.info("Excluding tables from dump", {
      database: config.mysql.database,
      tables: config.mysql.excludeTables,
    });
  }

  await rm(partPath, { force: true }).catch(() => undefined);

  const child = spawn(config.mysql.dumpBinary, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  const spawnState: { error: Error | null } = { error: null };
  child.once("error", (error) => {
    spawnState.error = error;
  });

  if (!child.stdout) {
    child.kill("SIGKILL");
    throw new MySqlError(
      spawnState.error
        ? `Failed to start ${config.mysql.dumpBinary}: ${spawnState.error.message}`
        : "Failed to capture mysqldump stdout",
    );
  }

  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < STDERR_LIMIT) {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(0, STDERR_LIMIT);
    }
  });

  const closePromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once("close", (code, sig) => resolve({ code, signal: sig }));
      child.once("error", () => resolve({ code: null, signal: null }));
    },
  );

  const hasher = createHasher((written) => {
    logger.info("Dump progress", { written: formatBytes(written), output: partPath });
    onProgress?.(written);
  });

  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const timeout = setTimeout(() => {
    timedOut = true;
    logger.warn("mysqldump timed out; terminating", { timeoutMs: config.mysql.dumpTimeoutMs });
    killTimer = terminate(child, killTimer);
  }, config.mysql.dumpTimeoutMs);

  const onAbort = () => {
    logger.warn("Dump aborted by signal");
    killTimer = terminate(child, killTimer);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const writeStream = createWriteStream(partPath, { mode: 0o600 });

  try {
    await pipeline(
      child.stdout,
      createGzip({ level: config.mysql.gzipLevel }),
      hasher.transform,
      writeStream,
    );
    const { code, signal: exitSignal } = await closePromise;

    if (spawnState.error) {
      throw new MySqlError(`Failed to start ${config.mysql.dumpBinary}: ${spawnState.error.message}`, {
        cause: spawnState.error,
      });
    }
    if (signal?.aborted) throw new CancelledError();
    if (timedOut) {
      throw new DumpTimeoutError(`mysqldump did not finish within ${config.mysql.dumpTimeoutMs}ms`);
    }
    if (exitSignal) {
      throw new MySqlError(`mysqldump terminated by signal ${exitSignal}`);
    }
    if (code !== 0) {
      const detail = firstLines(stderr) || `exit code ${code ?? "unknown"}`;
      throw new MySqlError(`mysqldump failed: ${detail}`);
    }

    const bytes = hasher.bytes();
    if (bytes < MIN_DUMP_BYTES) {
      throw new MySqlError(`Dump output is suspiciously small (${bytes} bytes)`);
    }

    const durationMs = Date.now() - startedAt;
    const md5 = hasher.md5.digest("hex");
    const sha256 = hasher.sha256.digest("hex");

    logger.info("Dump created", {
      file: partPath,
      size: formatBytes(bytes),
      durationMs,
      md5,
    });

    return {
      filePath: outputPath,
      partPath,
      bytes,
      md5,
      sha256,
      durationMs,
    };
  } catch (error) {
    killTimer = terminate(child, killTimer);
    await rm(partPath, { force: true }).catch(() => undefined);
    if (signal?.aborted) throw new CancelledError();
    if (timedOut) {
      throw new DumpTimeoutError(`mysqldump did not finish within ${config.mysql.dumpTimeoutMs}ms`);
    }
    if (spawnState.error) {
      throw new MySqlError(
        `Failed to start ${config.mysql.dumpBinary}: ${spawnState.error.message}`,
        { cause: spawnState.error },
      );
    }
    if (error instanceof MySqlError) throw error;
    const detail = firstLines(stderr);
    throw new MySqlError(
      `Dump pipeline failed${detail ? `: ${detail}` : ""}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    clearTimeout(timeout);
    if (killTimer) clearTimeout(killTimer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function terminate(
  child: ChildProcess,
  existing: ReturnType<typeof setTimeout> | null,
): ReturnType<typeof setTimeout> | null {
  if (existing) clearTimeout(existing);
  if (child.exitCode !== null || child.signalCode !== null) return null;
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }, 10_000);
  timer.unref?.();
  return timer;
}
