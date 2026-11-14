import { UploadError } from "../errors.js";
import type { Logger } from "../logger.js";
import type { DriveApi, DriveFile } from "./api.js";

export interface RetentionOptions {
  api: DriveApi;
  logger: Logger;
  folderId: string;
  keep: number;
  dryRun?: boolean;
}

export interface RetentionResult {
  total: number;
  deleted: DriveFile[];
  kept: DriveFile[];
}

export function selectExpired(files: DriveFile[], keep: number): DriveFile[] {
  if (keep < 0) return [];
  const sorted = [...files].sort((a, b) => {
    const aTime = a.createdTime ? Date.parse(a.createdTime) : 0;
    const bTime = b.createdTime ? Date.parse(b.createdTime) : 0;
    return bTime - aTime;
  });
  return sorted.slice(keep);
}

export async function applyRetention(options: RetentionOptions): Promise<RetentionResult> {
  const { api, logger, folderId, keep, dryRun = false } = options;
  const files = await api.listFiles(folderId);
  const expired = selectExpired(files, keep);

  if (expired.length === 0) {
    logger.info("Drive retention: nothing to delete", { folderId, total: files.length, keep });
    return { total: files.length, deleted: [], kept: files };
  }

  if (dryRun) {
    logger.info("Drive retention dry-run", {
      folderId,
      total: files.length,
      wouldDelete: expired.map((file) => file.name),
    });
    return { total: files.length, deleted: [], kept: selectExpired(files, 0).slice(0, keep) };
  }

  const deleted: DriveFile[] = [];
  const concurrency = 3;

  for (let index = 0; index < expired.length; index += concurrency) {
    const batch = expired.slice(index, index + concurrency);
    const results = await Promise.allSettled(
      batch.map(async (file) => {
        await api.deleteFile(file.id);
        return file;
      }),
    );
    for (const [batchIndex, result] of results.entries()) {
      const file = batch[batchIndex];
      if (!file) continue;
      if (result.status === "fulfilled") {
        deleted.push(file);
      } else {
        logger.warn("Failed to delete Drive file during retention", {
          name: file.name,
          id: file.id,
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
      }
    }
  }

  if (deleted.length === 0 && expired.length > 0) {
    throw new UploadError(
      `Drive retention could not delete any of ${expired.length} expired files in folder ${folderId}`,
    );
  }

  const kept = files.filter((file) => !deleted.some((item) => item.id === file.id));
  logger.info("Drive retention applied", {
    folderId,
    total: files.length,
    deleted: deleted.length,
    kept: kept.length,
    keep,
  });

  return { total: files.length, deleted, kept };
}
