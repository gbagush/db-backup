import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { z } from "zod";
import { ConfigError } from "./errors.js";
import type { LogLevel } from "./logger.js";
import { resolveClientBinary, resolveDumpBinary } from "./mysql/binaries.js";

const CHUNK_UNIT = 256 * 1024;

function loadDotEnv(): void {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.ENV_FILE,
    path.resolve(process.cwd(), ".env"),
    path.resolve(here, "../.env"),
    path.resolve(here, "../../.env"),
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      dotenv.config({ path: candidate, quiet: true });
      return;
    }
  }
}

const booleanFromString = z
  .enum(["true", "false"])
  .transform((value) => value === "true");

const noControlChars = (label: string) =>
  z.string().refine((value) => !/[\r\n]/.test(value), `${label} must not contain newlines`);

const schema = z.object({
  MYSQL_HOST: noControlChars("MYSQL_HOST").pipe(z.string().min(1)),
  MYSQL_PORT: z.coerce.number().int().min(1).max(65535).default(3306),
  MYSQL_DATABASE: noControlChars("MYSQL_DATABASE").pipe(z.string().min(1)),
  MYSQL_USER: noControlChars("MYSQL_USER").pipe(z.string().min(1)),
  MYSQL_PASSWORD: noControlChars("MYSQL_PASSWORD").default(""),
  MYSQL_BIN: z.string().default(""),
  MYSQLDUMP_BIN: z.string().default(""),
  MYSQLDUMP_EXTRA_ARGS: z.string().default(""),
  MYSQL_EXCLUDE_TABLES: z.string().default(""),
  DUMP_TIMEOUT_MS: z.coerce.number().int().positive().default(3_600_000),
  GZIP_LEVEL: z.coerce.number().int().min(1).max(9).default(6),
  VERIFY_GZIP: booleanFromString.default(true),

  STORAGE_TARGETS: z.string().default(""),
  STORAGE_TARGET: z.string().default("gdrive"),
  LOCAL_BACKUP_DIR: z.string().min(1).default("./backups"),
  LOCAL_RETENTION: z.coerce.number().int().min(1).default(30),
  LOCAL_KEEP_FAILED_HOURS: z.coerce.number().int().nonnegative().default(24),
  MIN_FREE_DISK_MB: z.coerce.number().int().nonnegative().default(1024),

  GOOGLE_CLIENT_ID: z.string().default(""),
  GOOGLE_CLIENT_SECRET: z.string().default(""),
  GOOGLE_REFRESH_TOKEN: z.string().default(""),
  GDRIVE_SCOPE: z.string().default("https://www.googleapis.com/auth/drive.file"),
  GDRIVE_BASE_FOLDER: z.string().min(1).default("mysql-backups"),
  GDRIVE_FOLDER_ID: z.string().default(""),
  GDRIVE_CHUNK_SIZE: z.coerce.number().int().min(CHUNK_UNIT).default(16 * 1024 * 1024),
  DRIVE_RETENTION: z.coerce.number().int().min(1).max(1000).default(24),

  DISCORD_WEBHOOK_URL: z.string().default(""),
  DISCORD_NOTIFY_ON: z.enum(["always", "failure"]).default("always"),
  DISCORD_FOOTER: z.string().default("GaprokUtils"),
  DISCORD_PROGRESS: booleanFromString.default(true),
  DISCORD_PROGRESS_INTERVAL_MS: z.coerce.number().int().min(1000).default(5000),

  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  TZ: z.string().default("Asia/Jakarta"),
  DRY_RUN: booleanFromString.default(false),
});

export type StorageTarget = "gdrive" | "local";

const LEGACY_STORAGE_TARGETS: Record<"gdrive" | "local" | "both", StorageTarget[]> = {
  gdrive: ["gdrive"],
  local: ["local"],
  both: ["gdrive", "local"],
};

const VALID_STORAGE_TARGETS = new Set<StorageTarget>(["gdrive", "local"]);

export function parseStorageTargets(value: string): StorageTarget[] {
  const parts = value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  if (parts.length === 0) {
    throw new ConfigError("STORAGE_TARGETS must contain at least one of: local, gdrive");
  }

  const targets: StorageTarget[] = [];
  for (const part of parts) {
    if (!VALID_STORAGE_TARGETS.has(part as StorageTarget)) {
      throw new ConfigError(
        `Invalid STORAGE_TARGETS value "${part}". Allowed values: local, gdrive`,
      );
    }
    const target = part as StorageTarget;
    if (!targets.includes(target)) targets.push(target);
  }
  return targets;
}

export interface Config {
  mysql: {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string;
    clientBinary: string;
    dumpBinary: string;
    extraArgs: string[];
    excludeTables: string[];
    dumpTimeoutMs: number;
    gzipLevel: number;
    verifyGzip: boolean;
  };
  storageTargets: StorageTarget[];
  local: {
    dir: string;
    stagingDir: string;
    retention: number;
    keepFailedHours: number;
    minFreeDiskMb: number;
  };
  drive: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    scope: string;
    baseFolder: string;
    folderId: string;
    chunkSize: number;
    retention: number;
  };
  discord: {
    webhookUrl: string;
    notifyOn: "always" | "failure";
    footer: string;
    progressEnabled: boolean;
    progressIntervalMs: number;
  };
  logLevel: LogLevel;
  timeZone: string;
  dryRun: boolean;
}

export function parseExtraArgs(value: string): string[] {
  const args: string[] = [];
  for (const token of value.split(/\s+/)) {
    if (token) args.push(token);
  }
  return args;
}

export function parseTableList(value: string): string[] {
  const tables: string[] = [];
  const seen = new Set<string>();

  for (const raw of value.split(",")) {
    const name = raw.trim();
    if (!name) continue;
    if (!/^[A-Za-z0-9_$]+$/.test(name)) {
      throw new ConfigError(
        `Invalid table name in MYSQL_EXCLUDE_TABLES: "${name}". ` +
          "Use unquoted table names containing only letters, digits, _, and $.",
      );
    }
    if (!seen.has(name)) {
      seen.add(name);
      tables.push(name);
    }
  }

  return tables;
}

export function sanitizeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function buildDumpName(database: string, date = new Date(), timeZone = "Asia/Jakarta"): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  return `${sanitizeName(database)}-${get("year")}-${get("month")}-${get("day")}_${get("hour")}-${get("minute")}-${get("second")}.sql.gz`;
}

export function parseConfig(env: NodeJS.ProcessEnv, overrides: { dryRun?: boolean } = {}): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`Invalid configuration: ${details}`);
  }

  const parsed = result.data;
  const dryRun = overrides.dryRun ?? parsed.DRY_RUN;

  if (parsed.GDRIVE_CHUNK_SIZE % CHUNK_UNIT !== 0) {
    throw new ConfigError(`GDRIVE_CHUNK_SIZE must be a multiple of ${CHUNK_UNIT} bytes (256 KiB)`);
  }

  let storageTargets: StorageTarget[];
  if (parsed.STORAGE_TARGETS.trim()) {
    storageTargets = parseStorageTargets(parsed.STORAGE_TARGETS);
  } else {
    const legacy = parsed.STORAGE_TARGET.trim().toLowerCase();
    const mapped = (LEGACY_STORAGE_TARGETS as Record<string, StorageTarget[] | undefined>)[
      legacy
    ];
    if (!mapped) {
      throw new ConfigError(
        `Invalid STORAGE_TARGET "${parsed.STORAGE_TARGET}". Allowed values: gdrive, local, both. ` +
          "Use STORAGE_TARGETS for combinations.",
      );
    }
    storageTargets = [...mapped];
  }

  const googleConfigured = Boolean(
    parsed.GOOGLE_CLIENT_ID && parsed.GOOGLE_CLIENT_SECRET && parsed.GOOGLE_REFRESH_TOKEN,
  );
  if (!dryRun && storageTargets.includes("gdrive") && !googleConfigured) {
    const missing = [
      ["GOOGLE_CLIENT_ID", parsed.GOOGLE_CLIENT_ID],
      ["GOOGLE_CLIENT_SECRET", parsed.GOOGLE_CLIENT_SECRET],
      ["GOOGLE_REFRESH_TOKEN", parsed.GOOGLE_REFRESH_TOKEN],
    ]
      .filter(([, value]) => !value)
      .map(([key]) => key);
    throw new ConfigError(
      `Missing Google credentials: ${missing.join(", ")}. Run \`bun run auth\` to obtain a refresh token, ` +
        `or remove "gdrive" from STORAGE_TARGETS.`,
    );
  }

  if (parsed.DISCORD_WEBHOOK_URL && !/^https:\/\//.test(parsed.DISCORD_WEBHOOK_URL)) {
    throw new ConfigError("DISCORD_WEBHOOK_URL must be an https:// URL");
  }

  const localDir = path.resolve(process.cwd(), parsed.LOCAL_BACKUP_DIR);

  return {
    mysql: {
      host: parsed.MYSQL_HOST,
      port: parsed.MYSQL_PORT,
      database: parsed.MYSQL_DATABASE,
      user: parsed.MYSQL_USER,
      password: parsed.MYSQL_PASSWORD,
      clientBinary: resolveClientBinary(parsed.MYSQL_BIN),
      dumpBinary: resolveDumpBinary(parsed.MYSQLDUMP_BIN),
      extraArgs: parseExtraArgs(parsed.MYSQLDUMP_EXTRA_ARGS),
      excludeTables: parseTableList(parsed.MYSQL_EXCLUDE_TABLES),
      dumpTimeoutMs: parsed.DUMP_TIMEOUT_MS,
      gzipLevel: parsed.GZIP_LEVEL,
      verifyGzip: parsed.VERIFY_GZIP,
    },
    storageTargets,
    local: {
      dir: localDir,
      stagingDir: path.join(localDir, ".staging"),
      retention: parsed.LOCAL_RETENTION,
      keepFailedHours: parsed.LOCAL_KEEP_FAILED_HOURS,
      minFreeDiskMb: parsed.MIN_FREE_DISK_MB,
    },
    drive: {
      clientId: parsed.GOOGLE_CLIENT_ID,
      clientSecret: parsed.GOOGLE_CLIENT_SECRET,
      refreshToken: parsed.GOOGLE_REFRESH_TOKEN,
      scope: parsed.GDRIVE_SCOPE,
      baseFolder: parsed.GDRIVE_BASE_FOLDER,
      folderId: parsed.GDRIVE_FOLDER_ID,
      chunkSize: parsed.GDRIVE_CHUNK_SIZE,
      retention: parsed.DRIVE_RETENTION,
    },
    discord: {
      webhookUrl: parsed.DISCORD_WEBHOOK_URL,
      notifyOn: parsed.DISCORD_NOTIFY_ON,
      footer: parsed.DISCORD_FOOTER,
      progressEnabled: parsed.DISCORD_PROGRESS,
      progressIntervalMs: parsed.DISCORD_PROGRESS_INTERVAL_MS,
    },
    logLevel: parsed.LOG_LEVEL,
    timeZone: parsed.TZ,
    dryRun,
  };
}

export function loadConfig(overrides: { dryRun?: boolean } = {}): Config {
  loadDotEnv();
  return parseConfig(process.env, overrides);
}

export { CHUNK_UNIT };
