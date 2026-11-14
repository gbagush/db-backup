import { open, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { LockHeldError } from "./errors.js";
import type { Logger } from "./logger.js";

interface LockPayload {
  pid: number;
  startedAt: string;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface Lock {
  path: string;
  release(): Promise<void>;
}

export async function acquireLock(lockPath: string, logger: Logger, staleMs = 6 * 60 * 60_000): Promise<Lock> {
  const resolved = path.resolve(lockPath);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(resolved, "wx");
      const payload: LockPayload = { pid: process.pid, startedAt: new Date().toISOString() };
      await handle.writeFile(JSON.stringify(payload));
      await handle.close();
      logger.debug("Acquired lock", { path: resolved, pid: process.pid });

      return {
        path: resolved,
        async release() {
          try {
            const current = JSON.parse(await readFile(resolved, "utf8")) as Partial<LockPayload>;
            if (current.pid === process.pid) {
              await rm(resolved, { force: true });
              logger.debug("Released lock", { path: resolved });
            }
          } catch {
            logger.debug("Lock already removed", { path: resolved });
          }
        },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;

      const info = await stat(resolved).catch(() => null);
      const age = info ? Date.now() - info.mtimeMs : 0;

      let existing: Partial<LockPayload> = {};
      try {
        existing = JSON.parse(await readFile(resolved, "utf8")) as Partial<LockPayload>;
      } catch {
        existing = {};
      }

      const alive = typeof existing.pid === "number" ? isProcessAlive(existing.pid) : false;
      if (alive && age < staleMs) {
        throw new LockHeldError(
          `Another backup run is in progress (pid ${existing.pid}, started ${existing.startedAt ?? "unknown"}). ` +
            `Lock file: ${resolved}`,
        );
      }

      logger.warn("Removing stale lock", {
        path: resolved,
        pid: existing.pid,
        ageMs: age,
        processAlive: alive,
      });
      await writeFile(resolved, JSON.stringify({ pid: 0, startedAt: new Date(0).toISOString() }));
      await rm(resolved, { force: true });
    }
  }

  throw new LockHeldError(`Unable to acquire lock ${resolved}`);
}
