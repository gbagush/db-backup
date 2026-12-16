import { mkdir, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { buildDumpName, sanitizeName, type Config } from "./config.js";
import {
  CancelledError,
  ConfigError,
  DumpVerifyError,
  MySqlError,
  UploadError,
  toErrorMessage,
} from "./errors.js";
import { createDriveAuth } from "./gdrive/auth.js";
import { DriveApi } from "./gdrive/api.js";
import { FolderResolver } from "./gdrive/folders.js";
import { applyRetention } from "./gdrive/retention.js";
import { uploadFileResumable, type UploadResult } from "./gdrive/upload.js";
import {
  applyLocalRetention,
  assertLocalDirectoryUsable,
  moveFile,
} from "./local-storage.js";
import { formatBytes, formatDuration, type Logger } from "./logger.js";
import { createNotifier, type DiscordNotifier } from "./notify.js";
import { createCredentialsFile, type CredentialsFile } from "./mysql/credentials.js";
import { checkDatabase } from "./mysql/database.js";
import { runDump } from "./mysql/dump.js";
import { verifyDump } from "./mysql/verify.js";

export interface RunOptions {
  config: Config;
  logger: Logger;
  keepLocal?: boolean;
}

export interface RunSummary {
  status: "success" | "failure";
  fileName?: string;
  localPath?: string;
  localBytes?: number;
  deletedFromLocal?: number;
  drivePath?: string;
  upload?: UploadResult;
  deletedFromDrive?: number;
  dryRun: boolean;
  durations: {
    dumpMs: number;
    verifyMs: number;
    uploadMs: number;
    totalMs: number;
  };
}

const MIB = 1024 * 1024;

export async function cleanupLocalDirectory(
  directory: string,
  keepHours: number,
  logger: Logger,
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch {
    return;
  }

  const cutoff = Date.now() - keepHours * 60 * 60_000;
  for (const entry of entries) {
    const target = path.join(directory, entry);
    if (entry.endsWith(".part")) {
      await rm(target, { force: true });
      logger.debug("Removed stale partial dump", { file: target });
      continue;
    }
    if (!entry.endsWith(".sql.gz")) continue;
    if (keepHours <= 0) continue;
    const info = await stat(target).catch(() => null);
    if (info && info.isFile() && info.mtimeMs < cutoff) {
      await rm(target, { force: true });
      logger.info("Removed old staged backup", {
        file: target,
        ageHours: Math.round((Date.now() - info.mtimeMs) / 3_600_000),
      });
    }
  }
}

export async function freeDiskMb(target: string): Promise<number> {
  let probe = path.resolve(target);
  for (;;) {
    try {
      const stats = await statfs(probe);
      return (Number(stats.bavail) * Number(stats.bsize)) / MIB;
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new MySqlError(`Cannot determine free disk space for ${target}`);
      }
      probe = parent;
    }
  }
}

async function ensureFreeDisk(target: string, minFreeDiskMb: number): Promise<void> {
  const free = await freeDiskMb(target);
  if (free < minFreeDiskMb) {
    throw new ConfigError(
      `Not enough free disk space at ${target}: ${Math.floor(free)} MiB available, ` +
        `${minFreeDiskMb} MiB required (MIN_FREE_DISK_MB)`,
    );
  }
}

function checkCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new CancelledError();
}

export async function runBackup(options: RunOptions): Promise<RunSummary> {
  const { config, logger, keepLocal = false } = options;
  const startedAt = Date.now();
  const target = { database: config.mysql.database, host: config.mysql.host };
  const localEnabled = config.storageTargets.includes("local");
  const driveEnabled = config.storageTargets.includes("gdrive");
  const dbFolderName = sanitizeName(config.mysql.database);

  const notifier: DiscordNotifier = createNotifier(
    {
      webhookUrl: config.discord.webhookUrl,
      notifyOn: config.discord.notifyOn,
      footer: config.discord.footer,
      progressEnabled: config.discord.progressEnabled,
      progressIntervalMs: config.discord.progressIntervalMs,
    },
    logger,
  );

  const summary: RunSummary = {
    status: "failure",
    dryRun: config.dryRun,
    durations: { dumpMs: 0, verifyMs: 0, uploadMs: 0, totalMs: 0 },
  };

  const controller = new AbortController();
  const onSignal = (signal: NodeJS.Signals) => {
    if (controller.signal.aborted) return;
    logger.warn("Received signal; aborting backup", { signal });
    controller.abort();
  };
  const sigintHandler = () => onSignal("SIGINT");
  const sigtermHandler = () => onSignal("SIGTERM");
  process.once("SIGINT", sigintHandler);
  process.once("SIGTERM", sigtermHandler);

  let credentials: CredentialsFile | null = null;
  let partPath: string | null = null;
  let phase = "🚀 Menyiapkan backup";

  try {
    await notifier.start(target, config.dryRun);
    if (config.dryRun) {
      logger.info("Dry-run: validating configuration and connectivity", {
        database: config.mysql.database,
        host: config.mysql.host,
        storageTargets: config.storageTargets,
      });
    }

    credentials = await createCredentialsFile({
      host: config.mysql.host,
      port: config.mysql.port,
      user: config.mysql.user,
      password: config.mysql.password,
    });

    phase = "🔌 Memeriksa koneksi database";
    await notifier.progress(phase, null);
    const dbInfo = await checkDatabase({ config, credentialsPath: credentials.path, logger });
    checkCancelled(controller.signal);

    const googleConfigured = Boolean(
      config.drive.clientId && config.drive.clientSecret && config.drive.refreshToken,
    );

    let drive: DriveApi | null = null;
    let folders: FolderResolver | null = null;
    let folderId: string | null = null;

    if (driveEnabled) {
      const auth = createDriveAuth({
        clientId: config.drive.clientId,
        clientSecret: config.drive.clientSecret,
        refreshToken: config.drive.refreshToken,
      });
      drive = new DriveApi({ auth, logger });
      folders = new FolderResolver({
        api: drive,
        logger,
        baseFolderName: config.drive.baseFolder,
        explicitFolderId: config.drive.folderId || undefined,
        dryRun: config.dryRun,
      });

      phase = "☁️ Memeriksa akses Google Drive";
      await notifier.progress(phase, null);

      if (googleConfigured) {
        await drive.getToken();
        folderId = await folders.resolveDatabaseFolder(config.mysql.database);
        logger.info("Drive preflight passed", {
          baseFolder: config.drive.baseFolder,
          folderId,
        });
      } else if (config.dryRun) {
        logger.warn(
          "Dry-run: Google credentials are incomplete; skipping Drive checks. " +
            "Fill GOOGLE_CLIENT_ID/SECRET/REFRESH_TOKEN (or run `bun run auth`) before a real backup.",
        );
      } else {
        throw new UploadError("Google credentials are not configured");
      }
    }

    if (localEnabled) {
      await assertLocalDirectoryUsable(config.local.dir);
    }
    await ensureFreeDisk(config.local.dir, config.local.minFreeDiskMb);
    checkCancelled(controller.signal);

    if (config.dryRun) {
      summary.status = "success";
      summary.durations.totalMs = Date.now() - startedAt;
      logger.info("Dry-run preflight passed", {
        database: config.mysql.database,
        server: dbInfo.serverVersion,
        storageTargets: config.storageTargets,
        googleConfigured: driveEnabled ? googleConfigured : false,
        localDir: localEnabled ? config.local.dir : undefined,
        freeDiskMb: Math.floor(await freeDiskMb(config.local.dir)),
      });
      await notifier.success({
        ...target,
        fileName: "(dry-run) no archive",
        bytes: 0,
        durations: summary.durations,
        dryRun: true,
      });
      return summary;
    }

    const stagingDir = path.join(config.local.stagingDir, dbFolderName);
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    await cleanupLocalDirectory(stagingDir, config.local.keepFailedHours, logger);
    await ensureFreeDisk(config.local.dir, config.local.minFreeDiskMb);

    const fileName = buildDumpName(config.mysql.database, new Date(), config.timeZone);
    const filePath = path.join(stagingDir, fileName);
    summary.fileName = fileName;

    phase = "🗃️ Menjalankan mysqldump";
    await notifier.progress(phase, null);
    logger.info("Dumping database", {
      database: config.mysql.database,
      file: filePath,
      gzipLevel: config.mysql.gzipLevel,
    });

    const dumpStart = Date.now();
    const dump = await runDump({
      config,
      credentialsPath: credentials.path,
      outputPath: filePath,
      logger,
      signal: controller.signal,
      onProgress: () => {
        void notifier.progress(phase, null);
      },
    });
    summary.durations.dumpMs = Date.now() - dumpStart;
    partPath = dump.partPath;
    checkCancelled(controller.signal);

    phase = "🔍 Memverifikasi arsip";
    await notifier.progress(phase, null);
    const verifyStart = Date.now();
    const verification = await verifyDump({
      filePath: dump.partPath,
      logger,
      verifyGzip: config.mysql.verifyGzip,
      expectedBytes: dump.bytes,
    });
    summary.durations.verifyMs = Date.now() - verifyStart;

    if (verification.md5 !== dump.md5) {
      throw new DumpVerifyError(
        `Dump checksum mismatch after verification: stream ${dump.md5}, file ${verification.md5}`,
      );
    }

    await rename(dump.partPath, filePath);
    partPath = null;
    logger.info("Dump finalized", {
      file: filePath,
      size: formatBytes(dump.bytes),
      md5: dump.md5,
    });
    checkCancelled(controller.signal);

    let archivePath = filePath;

    if (localEnabled) {
      const localDbDir = path.join(config.local.dir, dbFolderName);
      const localPath = path.join(localDbDir, fileName);
      phase = "💾 Menyimpan arsip ke penyimpanan lokal";
      await notifier.progress(phase, null);
      logger.info("Moving dump to local storage", {
        source: filePath,
        destination: localPath,
        size: formatBytes(dump.bytes),
      });
      await moveFile(filePath, localPath);
      archivePath = localPath;
      summary.localPath = localPath;
      summary.localBytes = dump.bytes;
      logger.info("Local backup saved", {
        file: localPath,
        size: formatBytes(dump.bytes),
      });

      try {
        const retention = await applyLocalRetention({
          directory: localDbDir,
          keep: config.local.retention,
          logger,
          dryRun: false,
        });
        summary.deletedFromLocal = retention.deleted.length;
      } catch (error) {
        logger.warn("Local retention failed (backup itself succeeded)", {
          error: toErrorMessage(error),
        });
      }
    }

    if (driveEnabled) {
      if (!drive || !folderId) {
        throw new UploadError("Google Drive folder is not resolved");
      }

      phase = "☁️ Mengunggah arsip ke Google Drive";
      await notifier.progress(phase, 0);
      logger.info("Uploading dump to Google Drive", {
        file: fileName,
        size: formatBytes(dump.bytes),
      });

      const uploadStart = Date.now();
      const uploaded = await uploadFileResumable({
        api: drive,
        logger,
        filePath: archivePath,
        fileName,
        folderId,
        chunkSize: config.drive.chunkSize,
        onProgress: (percent, sent, total) => {
          logger.info("Upload progress", {
            percent,
            uploaded: formatBytes(sent),
            total: formatBytes(total),
          });
          void notifier.progress(phase, percent);
        },
      });
      summary.upload = uploaded;
      summary.durations.uploadMs = Date.now() - uploadStart;
      summary.drivePath = `${config.drive.baseFolder}/${config.mysql.database}/${uploaded.name}`;

      if (uploaded.md5Checksum && uploaded.md5Checksum !== dump.md5) {
        throw new UploadError(
          `Uploaded MD5 mismatch: local ${dump.md5}, Drive ${uploaded.md5Checksum}`,
        );
      }
      if (!uploaded.md5Checksum) {
        logger.warn("Drive did not return md5Checksum; size verification passed but MD5 was skipped");
      }

      logger.info("Upload verified", {
        id: uploaded.id,
        size: formatBytes(uploaded.size),
        md5: uploaded.md5Checksum,
      });

      checkCancelled(controller.signal);

      try {
        const retention = await applyRetention({
          api: drive,
          logger,
          folderId,
          keep: config.drive.retention,
          dryRun: false,
        });
        summary.deletedFromDrive = retention.deleted.length;
      } catch (error) {
        logger.warn("Drive retention failed (backup itself succeeded)", {
          error: toErrorMessage(error),
        });
      }
    }

    if (!localEnabled) {
      if (keepLocal) {
        logger.info("Kept staged dump after upload", { file: filePath });
      } else {
        await rm(filePath, { force: true }).catch((error: unknown) => {
          logger.warn("Failed to remove local dump after upload", {
            file: filePath,
            error: toErrorMessage(error),
          });
        });
        logger.info("Removed local dump after upload", { file: filePath });
      }
    }

    summary.status = "success";
    summary.durations.totalMs = Date.now() - startedAt;
    logger.info("Backup run succeeded", {
      database: config.mysql.database,
      file: fileName,
      size: formatBytes(dump.bytes),
      local: summary.localPath,
      drive: summary.drivePath,
      deletedFromLocal: summary.deletedFromLocal ?? 0,
      deletedFromDrive: summary.deletedFromDrive ?? 0,
      total: formatDuration(summary.durations.totalMs),
    });

    await notifier.success({
      ...target,
      fileName: summary.upload?.name ?? fileName,
      bytes: summary.upload?.size ?? dump.bytes,
      durations: {
        dumpMs: summary.durations.dumpMs,
        uploadMs: summary.durations.uploadMs,
        totalMs: summary.durations.totalMs,
      },
      localPath: summary.localPath,
      deletedFromLocal: summary.deletedFromLocal,
      drivePath: summary.drivePath,
      deletedFromDrive: summary.deletedFromDrive,
    });

    return summary;
  } catch (error) {
    summary.status = "failure";
    summary.durations.totalMs = Date.now() - startedAt;
    const message = toErrorMessage(error);

    logger.error("Backup run failed", {
      error: message,
      database: config.mysql.database,
      phase,
    });

    await notifier.failure({
      ...target,
      error: message,
      phase,
      durations: {
        dumpMs: summary.durations.dumpMs,
        uploadMs: summary.durations.uploadMs,
        totalMs: summary.durations.totalMs,
      },
    });

    throw error;
  } finally {
    process.removeListener("SIGINT", sigintHandler);
    process.removeListener("SIGTERM", sigtermHandler);
    if (partPath) {
      await rm(partPath, { force: true }).catch(() => undefined);
    }
    await credentials?.cleanup();
  }
}
