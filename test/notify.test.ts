import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { afterAll as after, beforeAll as before, test } from "bun:test";
import {
  buildFailureEmbed,
  buildStartEmbed,
  buildSuccessEmbed,
  createNotifier,
  renderProgressBar,
} from "../src/notify.js";
import { createLogger } from "../src/logger.js";

const logger = createLogger("error");
const footer = "GaprokUtils";
const target = { database: "server_db", host: "127.0.0.1" };

interface Captured {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

let captured: Captured[] = [];
let server: ReturnType<typeof createServer>;
let baseUrl = "";

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

before(async () => {
  server = createServer(async (request, response) => {
    const body = await readBody(request);
    captured.push({
      method: request.method ?? "GET",
      url: request.url ?? "/",
      body: body ? (JSON.parse(body) as Record<string, unknown>) : {},
    });

    if (request.method === "POST") {
      const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
      const embed = (parsed.embeds as Array<Record<string, unknown>> | undefined)?.[0];
      const title = String(embed?.title ?? "");
      const id = title === "Backup Selesai" ? "msg-success" : "msg-start";
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ id }));
      return;
    }

    response.writeHead(200, { "Content-Type": "application/json" });
    response.end("{}");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to bind test server");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("renderProgressBar renders a 28 character bar", () => {
  const bar = renderProgressBar(25);
  assert.ok(bar.startsWith("["));
  assert.ok(bar.endsWith("] 25%"));
  assert.equal(bar.replace(/^\[|\].*$/g, "").length, 28);
  assert.ok(renderProgressBar(150).endsWith("] 100%"));
});

test("start embed targets the database", () => {
  const embed = buildStartEmbed(target, footer);
  assert.equal(embed.title, "Backup Dimulai");
  assert.equal(embed.color, 2850815);
  assert.deepEqual(embed.footer, { text: footer });
  const fields = embed.fields as Array<{ name: string; value: string }>;
  assert.deepEqual(
    fields.map((field) => field.name),
    ["🗄️ Database", "⏳ Progress"],
  );
  assert.ok(fields[0]?.value.includes("server_db (127.0.0.1)"));
});

test("success embed uses compact size and formatted durations", () => {
  const embed = buildSuccessEmbed(
    {
      ...target,
      fileName: "server_db-2026-11-14_13-42-43.sql.gz",
      bytes: 57_000_000,
      durations: { dumpMs: 42_000, uploadMs: 203_000, totalMs: 245_000 },
    },
    footer,
  );
  assert.equal(embed.title, "Backup Selesai");
  assert.equal(embed.color, 42558);
  const fields = embed.fields as Array<{ name: string; value: string; inline?: boolean }>;
  assert.deepEqual(
    fields.map((field) => field.name),
    ["🗄️ Database", "📦 Archive", "🗜️ Archive Size", "🗃️ Dump", "☁️ Upload", "⏱️ Total Time"],
  );
  assert.ok(fields[2]?.value.includes("57M"));
  assert.ok(fields[3]?.value.includes("42s"));
  assert.ok(fields[4]?.value.includes("3m 23s"));
  assert.ok(fields[5]?.value.includes("4m 5s"));
});

test("success embed includes local path and retention details", () => {
  const embed = buildSuccessEmbed(
    {
      ...target,
      fileName: "server_db-2026-11-14_13-42-43.sql.gz",
      bytes: 57_000_000,
      durations: { dumpMs: 42_000, uploadMs: 203_000, totalMs: 245_000 },
      localPath: "backups/server_db/server_db-2026-11-14_13-42-43.sql.gz",
      deletedFromLocal: 2,
    },
    footer,
  );
  const fields = embed.fields as Array<{ name: string; value: string }>;
  assert.ok(fields.some((field) => field.name === "📁 Lokal"));
  assert.ok(fields.some((field) => field.name === "🧹 Retention"));
  const retention = fields.find((field) => field.name === "🧹 Retention");
  assert.ok(retention?.value.includes("Lokal: 2"));
  assert.ok(String(embed.description).includes("penyimpanan lokal"));
});

test("failure embed includes a hint for database connection errors", () => {
  const embed = buildFailureEmbed(
    {
      ...target,
      error: "mysqldump failed: Access denied for user 'server_user'@'localhost'",
      phase: "Menjalankan mysqldump",
    },
    footer,
  );
  assert.equal(embed.title, "Backup Gagal");
  const fields = embed.fields as Array<{ name: string; value: string }>;
  assert.deepEqual(
    fields.map((field) => field.name),
    ["🗄️ Database", "🧭 Tahap", "🛠️ Log", "💡 Saran"],
  );
  assert.ok(fields[3]?.value.includes("MYSQL_HOST"));
});

test("notifier keeps a single message and edits it from start to success", async () => {
  captured = [];
  const notifier = createNotifier(
    {
      webhookUrl: `${baseUrl}/api/webhooks/1/token`,
      notifyOn: "always",
      footer,
      progressEnabled: true,
      progressIntervalMs: 0,
    },
    logger,
  );

  await notifier.start(target);
  await notifier.progress("Menjalankan mysqldump", null);
  await notifier.progress("Mengunggah arsip ke Google Drive", 20);
  await notifier.success({
    ...target,
    fileName: "server_db.sql.gz",
    bytes: 1000,
    durations: { dumpMs: 1000, uploadMs: 2000, totalMs: 3000 },
  });

  const posts = captured.filter((item) => item.method === "POST");
  const patches = captured.filter((item) => item.method === "PATCH");
  assert.equal(posts.length, 1, "only the start message is ever posted");
  assert.equal(patches.length, 3, "two progress edits plus the final edit");
  assert.ok(posts[0]?.url.includes("wait=true"));
  for (const patch of patches) {
    assert.ok(patch.url.includes("/messages/msg-start"), "edits target the same message");
  }
  const lastEmbed = (patches.at(-1)?.body.embeds as Array<{ title?: string }>)[0];
  assert.equal(lastEmbed?.title, "Backup Selesai");
});

test("failure edits the existing message instead of posting a new one", async () => {
  captured = [];
  const notifier = createNotifier(
    {
      webhookUrl: `${baseUrl}/api/webhooks/1/token`,
      notifyOn: "always",
      footer,
      progressEnabled: true,
      progressIntervalMs: 0,
    },
    logger,
  );

  await notifier.start(target);
  await notifier.progress("Mengunggah arsip ke Google Drive", 50);
  await notifier.failure({
    ...target,
    error: "boom",
    phase: "Mengunggah arsip ke Google Drive",
  });

  const posts = captured.filter((item) => item.method === "POST");
  const patches = captured.filter((item) => item.method === "PATCH");
  assert.equal(posts.length, 1);
  assert.equal(patches.length, 2, "one progress edit plus the final failure edit");
  const lastEmbed = (patches.at(-1)?.body.embeds as Array<{ title?: string }>)[0];
  assert.equal(lastEmbed?.title, "Backup Gagal");
});

test("a final status wins even when progress updates are still in flight", async () => {
  captured = [];
  const notifier = createNotifier(
    {
      webhookUrl: `${baseUrl}/api/webhooks/1/token`,
      notifyOn: "always",
      footer,
      progressEnabled: true,
      progressIntervalMs: 0,
    },
    logger,
  );

  await notifier.start(target);
  const pending = notifier.progress("Menjalankan mysqldump", 30);
  await notifier.success({
    ...target,
    fileName: "server_db.sql.gz",
    bytes: 1,
    durations: { totalMs: 1000 },
  });
  await pending;

  const patches = captured.filter((item) => item.method === "PATCH");
  const lastEmbed = (patches.at(-1)?.body.embeds as Array<{ title?: string }>)[0];
  assert.equal(lastEmbed?.title, "Backup Selesai");
  assert.equal(captured.filter((item) => item.method === "POST").length, 1);
});

test("notifier throttles rapid progress edits for the same phase", async () => {
  captured = [];
  const notifier = createNotifier(
    {
      webhookUrl: `${baseUrl}/api/webhooks/1/token`,
      notifyOn: "always",
      footer,
      progressEnabled: true,
      progressIntervalMs: 60_000,
    },
    logger,
  );

  await notifier.start(target);
  await notifier.progress("Mengunggah arsip ke Google Drive", 10);
  await notifier.progress("Mengunggah arsip ke Google Drive", 20);
  await notifier.progress("Mengunggah arsip ke Google Drive", 30);

  assert.equal(captured.filter((item) => item.method === "PATCH").length, 1);
});

test("notifyOn=failure suppresses start, progress, and success", async () => {
  captured = [];
  const notifier = createNotifier(
    {
      webhookUrl: `${baseUrl}/api/webhooks/1/token`,
      notifyOn: "failure",
      footer,
      progressEnabled: true,
      progressIntervalMs: 0,
    },
    logger,
  );

  await notifier.start(target);
  await notifier.progress("Menjalankan mysqldump", 50);
  await notifier.success({
    ...target,
    fileName: "server_db.sql.gz",
    bytes: 1000,
    durations: { totalMs: 1000 },
  });

  assert.equal(captured.length, 0);

  await notifier.failure({ ...target, error: "boom" });
  assert.equal(captured.filter((item) => item.method === "POST").length, 1);
});
