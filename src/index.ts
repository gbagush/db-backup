#!/usr/bin/env bun
import { loadConfig } from "./config.js";
import { isAppError, toErrorMessage } from "./errors.js";
import { acquireLock, type Lock } from "./lock.js";
import { createLogger } from "./logger.js";
import { runBackup } from "./run.js";

interface CliOptions {
  dryRun: boolean;
  keepLocal: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { dryRun: false, keepLocal: false, help: false };

  for (const arg of argv) {
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--keep-local") {
      options.keepLocal = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function printHelp(): void {
  process.stdout.write(
    `Usage: bun run start -- [options]\n\n` +
      `Options:\n` +
      `  --dry-run       Validate config, MySQL access, and configured storage targets only\n` +
      `  --keep-local    Keep the staged dump after upload when local is not a target\n` +
      `  -h, --help      Show this help\n`,
  );
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${toErrorMessage(error)}\n`);
    printHelp();
    process.exitCode = 1;
    return;
  }

  if (options.help) {
    printHelp();
    return;
  }

  let lock: Lock | null = null;
  try {
    const config = loadConfig({ dryRun: options.dryRun });
    const logger = createLogger(config.logLevel);

    if (!config.dryRun) {
      lock = await acquireLock("./.backup.lock", logger);
    }

    await runBackup({ config, logger, keepLocal: options.keepLocal });
    process.exitCode = 0;
  } catch (error) {
    const message = toErrorMessage(error);
    process.stderr.write(`${JSON.stringify({ level: "error", message })}\n`);
    if (isAppError(error)) {
      process.exitCode = error.exitCode;
    } else {
      process.exitCode = 1;
    }
  } finally {
    await lock?.release();
  }
}

await main();
