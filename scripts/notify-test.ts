#!/usr/bin/env bun
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import {
  buildFailureEmbed,
  buildStartEmbed,
  buildSuccessEmbed,
  createNotifier,
} from "../src/notify.js";

function usage(): void {
  process.stdout.write(
    "Usage: bun run notify:test [--send]\n\n" +
      "Prints the Discord embeds (start, success, failure).\n" +
      "Add --send to watch a single message being edited from start to success.\n",
  );
}

async function main(): Promise<void> {
  const send = process.argv.includes("--send");
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    usage();
    return;
  }

  const config = loadConfig({ dryRun: true });
  const logger = createLogger(config.logLevel);
  const footer = config.discord.footer;

  const target = { database: "server_db", host: "127.0.0.1:3306" };
  const fileName = "server_db-2026-11-14_13-42-43.sql.gz";

  const start = buildStartEmbed(target, footer);
  const success = buildSuccessEmbed(
    {
      ...target,
      fileName,
      bytes: 57_000_000,
      durations: { dumpMs: 42_000, uploadMs: 203_000, totalMs: 245_000 },
      localPath: "backups/server_db/server_db-2026-11-14_13-42-43.sql.gz",
      deletedFromLocal: 1,
      drivePath: "mysql-backups/server_db/server_db-2026-11-14_13-42-43.sql.gz",
      deletedFromDrive: 2,
    },
    footer,
  );
  const failure = buildFailureEmbed(
    {
      ...target,
      error: "mysqldump failed: Access denied for user 'server_user'@'localhost'",
      phase: "🗃️ Menjalankan mysqldump",
    },
    footer,
  );

  process.stdout.write(`${JSON.stringify({ start, success, failure }, null, 2)}\n`);

  if (!send) {
    process.stdout.write("\nDry preview only. Re-run with --send to deliver to Discord.\n");
    return;
  }

  if (!config.discord.webhookUrl) {
    process.stderr.write("DISCORD_WEBHOOK_URL is not set; cannot send.\n");
    process.exitCode = 1;
    return;
  }

  const notifier = createNotifier(
    {
      webhookUrl: config.discord.webhookUrl,
      notifyOn: "always",
      footer,
      progressEnabled: true,
      progressIntervalMs: 0,
    },
    logger,
  );

  await notifier.start(target);
  await notifier.progress("🗃️ Menjalankan mysqldump", null);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  await notifier.progress("☁️ Mengunggah arsip ke Google Drive", 45);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  await notifier.progress("☁️ Mengunggah arsip ke Google Drive", 90);
  await notifier.success({
    ...target,
    fileName,
    bytes: 57_000_000,
    durations: { dumpMs: 42_000, uploadMs: 203_000, totalMs: 245_000 },
    localPath: "backups/server_db/server_db-2026-11-14_13-42-43.sql.gz",
    deletedFromLocal: 1,
    drivePath: "mysql-backups/server_db/server_db-2026-11-14_13-42-43.sql.gz",
    deletedFromDrive: 2,
  });

  process.stdout.write(
    "Sent a single Discord message edited from start to success.\n" +
      "The failure embed is shown in the preview above; run again with a failing " +
      "job to see it edited in place.\n",
  );
}

await main();
