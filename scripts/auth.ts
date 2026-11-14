#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { OAuth2Client } from "google-auth-library";
import dotenv from "dotenv";

const PORT = 53682;
const REDIRECT_URI = `http://127.0.0.1:${PORT}`;
const SCOPE = "https://www.googleapis.com/auth/drive.file";

function fail(message: string): never {
  process.stderr.write(`\n[error] ${message}\n`);
  process.exit(1);
}

async function updateEnvFile(envPath: string, key: string, value: string): Promise<void> {
  let content = "";
  try {
    content = await readFile(envPath, "utf8");
  } catch {
    content = "";
  }

  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, "m");
  if (pattern.test(content)) {
    content = content.replace(pattern, line);
  } else {
    content = `${content.trimEnd()}\n${line}\n`;
  }
  await writeFile(envPath, content, { mode: 0o600 });
}

function openBrowser(url: string): void {
  const command =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // ignore: the URL is printed for manual opening
  }
}

async function main(): Promise<void> {
  const envPath = path.resolve(process.cwd(), ".env");
  dotenv.config({ path: envPath, quiet: true });

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const scope = process.env.GDRIVE_SCOPE || SCOPE;

  if (!clientId || !clientSecret) {
    fail(
      "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set in .env.\n" +
        "Create them in Google Cloud Console -> APIs & Services -> Credentials -> OAuth client ID (Desktop app).",
    );
  }

  const client = new OAuth2Client({
    clientId,
    clientSecret,
    redirectUri: REDIRECT_URI,
  });

  const state = randomBytes(24).toString("hex");
  const authUrl = client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: [scope],
    state,
  });

  const server = createServer(async (request, response) => {
    if (!request.url) return;
    const url = new URL(request.url, REDIRECT_URI);

    if (url.pathname !== "/") {
      response.writeHead(404).end("Not found");
      return;
    }

    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const returnedState = url.searchParams.get("state");

    if (error) {
      response.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      response.end(`<h1>Authorization failed</h1><p>${error}</p>`);
      server.close();
      fail(`Google returned an error: ${error}`);
    }

    if (!code || returnedState !== state) {
      response.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
      response.end("<h1>Invalid callback</h1><p>Missing code or state mismatch. Try again.</p>");
      return;
    }

    try {
      const { tokens } = await client.getToken({ code, redirect_uri: REDIRECT_URI });
      if (!tokens.refresh_token) {
        response.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        response.end(
          "<h1>No refresh token returned</h1><p>Revoke the app at myaccount.google.com/permissions and run again.</p>",
        );
        server.close();
        fail(
          "Google did not return a refresh token. Revoke the app's access at " +
            "https://myaccount.google.com/permissions then run `bun run auth` again.",
        );
      }

      await updateEnvFile(envPath, "GOOGLE_REFRESH_TOKEN", tokens.refresh_token);
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        "<h1>Authorization complete</h1><p>Refresh token saved to .env. You can close this tab.</p>",
      );
      process.stdout.write("\n[ok] Refresh token saved to .env\n");
      process.stdout.write(`[ok] Scope: ${scope}\n`);
      server.close();
      setTimeout(() => process.exit(0), 250);
    } catch (err) {
      response.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
      response.end("<h1>Token exchange failed</h1><p>Check the terminal for details.</p>");
      server.close();
      fail(`Token exchange failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      fail(`Port ${PORT} is already in use. Close the other process and try again.`);
    }
    fail(`Local server error: ${error.message}`);
  });

  server.listen(PORT, "127.0.0.1", () => {
    process.stdout.write("\nOpen this URL in your browser to authorize Google Drive access:\n\n");
    process.stdout.write(`${authUrl}\n\n`);
    process.stdout.write(`Waiting for the callback on ${REDIRECT_URI} ...\n`);
    openBrowser(authUrl);
  });

  const timeout = setTimeout(
    () => {
      process.stderr.write("\n[error] Timed out waiting for authorization (10 minutes).\n");
      server.close();
      process.exit(1);
    },
    10 * 60_000,
  );
  timeout.unref();
}

await main();
