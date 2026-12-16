import { constants } from "node:fs";
import { access, copyFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { LocalStorageError } from "./errors.js";
import { formatBytes, type Logger } from "./logger.js";

const BACKUP_EXTENSION = ".sql.gz";

export interface LocalBackupFile {
  name: string;
  path: string;
  mtimeMs: number;
  bytes: number;
}

export interface LocalRetentionOptions {
  directory: string;
  keep: number;
  logger: Logger;
  dryRun?: boolean;
}

export interface LocalRetentionResult {
  total: number;
  deleted: LocalBackupFile[];
  kept: LocalBackupFile[];
}

export function selectExpiredLocal(files: LocalBackupFile[], keep: number): LocalBackupFile[] {
  if (keep < 0) return [];
  const sorted = [...files].sort((a, b) => b.mtimeMs - a.mtimeMs);
  return sorted.slice(keep);
}

export async function listLocalBackups(directory: string): Promise<LocalBackupFile[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new LocalStorageError(`Failed to list local backups in ${directory}`, { cause: error });
  }

  const files: LocalBackupFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(BACKUP_EXTENSION)) continue;
    const filePath = path.join(directory, entry.name);
    const info = await stat(filePath).catch(() => null);
    if (!info) continue;
    files.push({ name: entry.name, path: filePath, mtimeMs: info.mtimeMs, bytes: info.size });
  }
  return files;
}

export async function applyLocalRetention(options: LocalRetentionOptions): Promise<LocalRetentionResult> {
  const { directory, keep, logger, dryRun = false } = options;
  const files = await listLocalBackups(directory);
  const sorted = [...files].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const expired = selectExpiredLocal(sorted, keep);

  if (expired.length === 0) {
    logger.info("Local retention: nothing to delete", {
      directory,
      total: files.length,
      keep,
    });
    return { total: files.length, deleted: [], kept: files };
  }

  if (dryRun) {
    logger.info("Local retention dry-run", {
      directory,
      total: files.length,
      wouldDelete: expired.map((file) => file.name),
    });
    return { total: files.length, deleted: [], kept: sorted.slice(0, keep) };
  }

  const deleted: LocalBackupFile[] = [];
  for (const file of expired) {
    try {
      await rm(file.path, { force: true });
      deleted.push(file);
      logger.info("Removed old local backup", {
        file: file.path,
        size: formatBytes(file.bytes),
        ageHours: Math.round((Date.now() - file.mtimeMs) / 3_600_000),
      });
    } catch (error) {
      logger.warn("Failed to delete local backup during retention", {
        file: file.path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (deleted.length === 0) {
    throw new LocalStorageError(
      `Local retention could not delete any of ${expired.length} expired files in ${directory}`,
    );
  }

  const deletedPaths = new Set(deleted.map((file) => file.path));
  const kept = files.filter((file) => !deletedPaths.has(file.path));
  logger.info("Local retention applied", {
    directory,
    total: files.length,
    deleted: deleted.length,
    kept: kept.length,
    keep,
  });

  return { total: files.length, deleted, kept };
}

export async function moveFile(source: string, destination: string): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true });
  try {
    await rename(source, destination);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") {
      throw new LocalStorageError(`Failed to move ${source} to ${destination}`, { cause: error });
    }
  }

  try {
    await copyFile(source, destination);
    await rm(source, { force: true });
  } catch (error) {
    await rm(destination, { force: true }).catch(() => {});
    throw new LocalStorageError(`Failed to copy ${source} to ${destination}`, { cause: error });
  }
}

export async function assertLocalDirectoryUsable(directory: string): Promise<void> {
  let current = path.resolve(directory);
  for (;;) {
    try {
      const info = await stat(current);
      if (!info.isDirectory()) {
        throw new LocalStorageError(`Local backup path is not a directory: ${current}`);
      }
      await access(current, constants.W_OK | constants.X_OK);
      return;
    } catch (error) {
      if (error instanceof LocalStorageError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new LocalStorageError(`Local backup directory is not writable: ${current}`, {
          cause: error,
        });
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw new LocalStorageError(`No writable parent directory for local backup path: ${directory}`);
      }
      current = parent;
    }
  }
}
