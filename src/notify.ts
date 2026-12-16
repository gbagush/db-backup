import { toErrorMessage } from "./errors.js";
import { formatBytesCompact, formatDuration, type Logger } from "./logger.js";

export type NotifyMode = "always" | "failure";

export interface NotifyTarget {
  database: string;
  host: string;
}

export interface NotifyDurations {
  dumpMs?: number;
  uploadMs?: number;
  totalMs?: number;
}

export interface NotifySuccessInput extends NotifyTarget {
  fileName: string;
  bytes: number;
  durations: NotifyDurations;
  localPath?: string;
  deletedFromLocal?: number;
  drivePath?: string;
  deletedFromDrive?: number;
  dryRun?: boolean;
}

export interface NotifyFailureInput extends NotifyTarget {
  error: string;
  phase?: string;
  durations?: NotifyDurations;
}

export interface NotifierOptions {
  webhookUrl: string;
  notifyOn: NotifyMode;
  footer: string;
  progressEnabled: boolean;
  progressIntervalMs: number;
  logger: Logger;
}

const COLORS = {
  start: 0x2b7fff,
  success: 0xa63e,
  failure: 0xe7000b,
} as const;

const MAX_FIELD = 1000;
const PROGRESS_BAR_WIDTH = 28;

type DiscordField = { name: string; value: string; inline?: boolean };
type DiscordEmbed = Record<string, unknown>;

export function renderProgressBar(
  percent: number,
  width = PROGRESS_BAR_WIDTH,
): string {
  const safe = Math.max(0, Math.min(100, Math.round(percent)));
  const filled = Math.round((safe / 100) * width);
  return `[${"=".repeat(filled)}${" ".repeat(width - filled)}] ${safe}%`;
}

function codeBlock(value: string, max = MAX_FIELD): string {
  const sanitized = value
    .replace(/`/g, "'")
    .replace(/\r?\n{3,}/g, "\n\n")
    .trim();
  const clipped =
    sanitized.length > max ? `${sanitized.slice(0, max - 1)}…` : sanitized;
  return `\`\`\`\n${clipped}\n\`\`\``;
}

function targetValue(target: NotifyTarget): string {
  return codeBlock(`${target.database} (${target.host})`);
}

function durationValue(ms: number | undefined): string | null {
  if (ms === undefined || ms <= 0) return null;
  return codeBlock(formatDuration(ms));
}

function hintForError(error: string): string | null {
  if (/invalid_grant|invalid_client|OAuth refresh/i.test(error)) {
    return "Token Google sudah tidak berlaku. Jalankan `bun run auth` untuk memperbaruinya.";
  }
  if (/quota|storageQuotaExceeded/i.test(error)) {
    return "Ruang Google Drive penuh. Kosongkan arsip lama atau tambah kuota penyimpanan.";
  }
  if (
    /accessNotConfigured|has not been used in project|is disabled/i.test(error)
  ) {
    return "Aktifkan Google Drive API pada project Google Cloud kamu, lalu jalankan ulang.";
  }
  if (
    /access denied|Unknown database|Can't connect|ECONNREFUSED|connect ETIMEDOUT/i.test(
      error,
    )
  ) {
    return "Periksa MYSQL_HOST/PORT/USER/PASSWORD dan pastikan Allow from database mengizinkan mesin ini.";
  }
  if (/mysqldump|Dump pipeline|timed out|timeout/i.test(error)) {
    return "Dump database gagal atau melebihi batas waktu. Cek koneksi database dan DUMP_TIMEOUT_MS.";
  }
  if (/gzip|Dump is incomplete|DumpVerify|marker/i.test(error)) {
    return "Arsip dump tidak lengkap. Backup tidak diunggah; periksa beban database dan coba ulang.";
  }
  if (/checksum|md5|size mismatch/i.test(error)) {
    return "Ukuran/checksum arsip tidak cocok. Coba jalankan ulang backup.";
  }
  if (/lock|in progress/i.test(error)) {
    return "Masih ada proses backup lain yang berjalan. Tunggu sampai proses itu selesai.";
  }
  if (/ENOSPC|no space|disk/i.test(error)) {
    return "Disk lokal hampir penuh. Kosongkan arsip lama atau tambah kapasitas penyimpanan.";
  }
  return null;
}

function baseEmbed(footer: string): DiscordEmbed {
  return { footer: { text: footer }, timestamp: new Date().toISOString() };
}

export function buildStartEmbed(
  target: NotifyTarget,
  footer: string,
  dryRun = false,
): DiscordEmbed {
  return {
    ...baseEmbed(footer),
    title: "Backup Dimulai",
    description: dryRun
      ? "Pemeriksaan awal (dry-run) sedang berjalan. Tidak ada dump yang dibuat atau diunggah."
      : "Backup database dimulai. Dump akan dibuat, diverifikasi, lalu disimpan ke tujuan penyimpanan yang dikonfigurasi.",
    color: COLORS.start,
    fields: [
      { name: "🗄️ Database", value: targetValue(target) },
      { name: "⏳ Progress", value: codeBlock("🚀 Menyiapkan backup…") },
    ],
  };
}

export function buildProgressEmbed(
  target: NotifyTarget,
  phase: string,
  percent: number | null,
  footer: string,
): DiscordEmbed {
  const progressBody =
    percent === null ? `${phase}…` : `${phase}\n${renderProgressBar(percent)}`;

  return {
    ...baseEmbed(footer),
    title: "Backup Dimulai",
    description: "Backup sedang berjalan. Mohon tunggu hingga proses selesai.",
    color: COLORS.start,
    fields: [
      { name: "🗄️ Database", value: targetValue(target) },
      { name: "⏳ Progress", value: codeBlock(progressBody) },
    ],
  };
}

export function buildSuccessEmbed(
  input: NotifySuccessInput,
  footer: string,
): DiscordEmbed {
  const fields: DiscordField[] = [
    { name: "🗄️ Database", value: targetValue(input) },
    { name: "📦 Archive", value: codeBlock(input.fileName), inline: true },
    {
      name: "🗜️ Archive Size",
      value: codeBlock(formatBytesCompact(input.bytes)),
    },
  ];

  const dump = durationValue(input.durations.dumpMs);
  if (dump) fields.push({ name: "🗃️ Dump", value: dump, inline: true });

  const upload = durationValue(input.durations.uploadMs);
  if (upload) fields.push({ name: "☁️ Upload", value: upload, inline: true });

  const total = durationValue(input.durations.totalMs);
  if (total) fields.push({ name: "⏱️ Total Time", value: total, inline: true });

  if (input.localPath) {
    fields.push({ name: "📁 Lokal", value: codeBlock(input.localPath) });
  }

  if (input.drivePath) {
    fields.push({ name: "📁 Drive", value: codeBlock(input.drivePath) });
  }

  const retentionParts: string[] = [];
  if (input.deletedFromLocal && input.deletedFromLocal > 0) {
    retentionParts.push(`Lokal: ${input.deletedFromLocal} arsip lama dibersihkan`);
  }
  if (input.deletedFromDrive && input.deletedFromDrive > 0) {
    retentionParts.push(`Drive: ${input.deletedFromDrive} arsip lama dibersihkan`);
  }
  if (retentionParts.length > 0) {
    fields.push({
      name: "🧹 Retention",
      value: codeBlock(retentionParts.join("\n")),
    });
  }

  const destinations: string[] = [];
  if (input.localPath) destinations.push("penyimpanan lokal");
  if (input.drivePath) destinations.push("Google Drive");
  const destinationText =
    destinations.length > 0 ? destinations.join(" dan ") : "tujuan penyimpanan";

  return {
    ...baseEmbed(footer),
    title: "Backup Selesai",
    description: input.dryRun
      ? "Pemeriksaan awal (dry-run) selesai tanpa kendala. Konfigurasi siap dipakai."
      : `Backup selesai. Arsip database sudah tersimpan aman di ${destinationText}.`,
    color: COLORS.success,
    fields,
  };
}

export function buildFailureEmbed(
  input: NotifyFailureInput,
  footer: string,
): DiscordEmbed {
  const fields: DiscordField[] = [
    { name: "🗄️ Database", value: targetValue(input) },
  ];

  if (input.phase) {
    fields.push({
      name: "🧭 Tahap",
      value: codeBlock(input.phase),
      inline: true,
    });
  }

  fields.push({ name: "🛠️ Log", value: codeBlock(input.error) });

  const hint = hintForError(input.error);
  if (hint) {
    fields.push({ name: "💡 Saran", value: codeBlock(hint) });
  }

  return {
    ...baseEmbed(footer),
    title: "Backup Gagal",
    description:
      "Backup gagal diselesaikan. Salinan yang sudah tersimpan tidak dihapus agar data tetap aman.",
    color: COLORS.failure,
    fields,
  };
}

interface ProgressState {
  phase: string;
  percent: number | null;
  sentAt: number;
}

export class DiscordNotifier {
  private readonly options: NotifierOptions;
  private messageId: string | null = null;
  private startFailed = false;
  private last: ProgressState | null = null;
  private finished = false;
  private target: NotifyTarget | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: NotifierOptions) {
    this.options = options;
  }

  get enabled(): boolean {
    return Boolean(this.options.webhookUrl);
  }

  get sendsStart(): boolean {
    return this.enabled && this.options.notifyOn === "always";
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task, task).catch((error: unknown) => {
      this.options.logger.warn("Discord notification task failed", {
        error: toErrorMessage(error),
      });
    });
    this.queue = run;
    return run;
  }

  async start(target: NotifyTarget, dryRun = false): Promise<void> {
    this.target = { database: target.database, host: target.host };
    if (!this.sendsStart) return;
    const embed = buildStartEmbed(this.target, this.options.footer, dryRun);
    await this.enqueue(async () => {
      this.messageId = await this.postMessage(embed);
      this.last = {
        phase: "🚀 Menyiapkan backup",
        percent: null,
        sentAt: Date.now(),
      };
    });
  }

  async progress(phase: string, percent: number | null): Promise<void> {
    if (
      !this.sendsStart ||
      !this.options.progressEnabled ||
      this.startFailed ||
      this.finished
    ) {
      return;
    }
    if (this.messageId === null || this.target === null) return;

    const target = this.target;
    await this.enqueue(async () => {
      if (this.finished || this.startFailed || this.messageId === null) return;

      const now = Date.now();
      const previous = this.last;

      if (previous && previous.phase === phase) {
        if (percent === null) return;
        const delta =
          previous.percent === null ? 100 : percent - previous.percent;
        const timeSince = now - previous.sentAt;
        const atEnd = percent >= 100;
        if (
          !atEnd &&
          (delta < 5 || timeSince < this.options.progressIntervalMs)
        ) {
          return;
        }
      }

      const embed = buildProgressEmbed(
        target,
        phase,
        percent,
        this.options.footer,
      );
      const edited = await this.editMessage(embed);
      if (edited) {
        this.last = { phase, percent, sentAt: now };
      }
    });
  }

  async success(input: NotifySuccessInput): Promise<void> {
    if (this.finished) return;
    if (!this.sendsStart) {
      this.options.logger.debug(
        "Skipping success notification (notifyOn=failure)",
      );
      return;
    }
    this.finished = true;
    const embed = buildSuccessEmbed(input, this.options.footer);
    await this.enqueue(() => this.finishWith(embed));
  }

  async failure(input: NotifyFailureInput): Promise<void> {
    if (this.finished) return;
    if (!this.enabled) {
      this.options.logger.debug(
        "Discord webhook not configured; skipping failure notification",
      );
      return;
    }
    this.finished = true;
    const embed = buildFailureEmbed(input, this.options.footer);
    await this.enqueue(() => this.finishWith(embed));
  }

  private async finishWith(embed: DiscordEmbed): Promise<void> {
    if (this.messageId !== null) {
      const edited = await this.editMessage(embed);
      if (!edited) {
        this.options.logger.warn(
          "Failed to update the Discord message with the final status; not sending a new message",
        );
      }
      return;
    }
    this.messageId = await this.postMessage(embed);
  }

  private webhookBase(): string | null {
    if (!this.options.webhookUrl) return null;
    return this.options.webhookUrl.split("?")[0]?.replace(/\/+$/, "") ?? null;
  }

  private async postMessage(embed: DiscordEmbed): Promise<string | null> {
    const base = this.webhookBase();
    if (!base) return null;

    const body = JSON.stringify({
      content: null,
      embeds: [embed],
      attachments: [],
    });
    const result = await this.request(`${base}?wait=true`, "POST", body);
    if (!result) {
      if (embed.title === "Backup Dimulai") this.startFailed = true;
      return null;
    }

    try {
      const parsed = (await result.json()) as { id?: string };
      return parsed.id ?? null;
    } catch {
      return null;
    }
  }

  private async editMessage(embed: DiscordEmbed): Promise<boolean> {
    const base = this.webhookBase();
    if (!base || !this.messageId) return false;
    const url = `${base}/messages/${encodeURIComponent(this.messageId)}`;
    const result = await this.request(
      url,
      "PATCH",
      JSON.stringify({ embeds: [embed] }),
    );
    return result !== null;
  }

  private async request(
    url: string,
    method: string,
    body: string,
  ): Promise<Response | null> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(url, {
          method,
          headers: { "Content-Type": "application/json" },
          body,
          signal: AbortSignal.timeout(10_000),
        });

        if (response.status === 429) {
          const payload = (await response.json().catch(() => ({}))) as {
            retry_after?: number;
          };
          const waitMs = Math.min((payload.retry_after ?? 1) * 1000, 15_000);
          this.options.logger.debug("Discord rate limited; waiting", {
            waitMs,
          });
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          continue;
        }

        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw new Error(
            `Discord responded with HTTP ${response.status}: ${text.slice(0, 200)}`,
          );
        }

        return response;
      } catch (error) {
        if (attempt >= 2) {
          this.options.logger.warn("Failed to deliver Discord notification", {
            method,
            error: toErrorMessage(error),
          });
          return null;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, 2_000 * (attempt + 1)),
        );
      }
    }
    return null;
  }
}

export function createNotifier(
  config: {
    webhookUrl: string;
    notifyOn: NotifyMode;
    footer: string;
    progressEnabled: boolean;
    progressIntervalMs: number;
  },
  logger: Logger,
): DiscordNotifier {
  return new DiscordNotifier({
    webhookUrl: config.webhookUrl,
    notifyOn: config.notifyOn,
    footer: config.footer,
    progressEnabled: config.progressEnabled,
    progressIntervalMs: config.progressIntervalMs,
    logger,
  });
}
