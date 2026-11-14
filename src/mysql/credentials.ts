import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ConfigError, MySqlError, toErrorMessage } from "../errors.js";

export interface MySqlConnection {
  host: string;
  port: number;
  user: string;
  password: string;
}

export interface CredentialsFile {
  path: string;
  cleanup(): Promise<void>;
}

function assertSafe(label: string, value: string): void {
  if (/[\r\n]/.test(value)) {
    throw new ConfigError(`${label} must not contain newlines`);
  }
}

export function escapeOptionValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function renderClientConfig(connection: MySqlConnection): string {
  const { host, port, user, password } = connection;
  assertSafe("MYSQL_HOST", host);
  assertSafe("MYSQL_USER", user);
  assertSafe("MYSQL_PASSWORD", password);

  const lines = ["[client]", `host="${escapeOptionValue(host)}"`, `port=${port}`, `user="${escapeOptionValue(user)}"`];
  if (password.length > 0) {
    lines.push(`password="${escapeOptionValue(password)}"`);
  }
  return `${lines.join("\n")}\n`;
}

export async function createCredentialsFile(connection: MySqlConnection): Promise<CredentialsFile> {
  const content = renderClientConfig(connection);
  let directory: string;
  try {
    directory = await mkdtemp(path.join(os.tmpdir(), "mysql-backup-"));
  } catch (error) {
    throw new MySqlError(`Failed to create temporary credentials directory: ${toErrorMessage(error)}`, {
      cause: error,
    });
  }

  const filePath = path.join(directory, "client.cnf");
  try {
    await writeFile(filePath, content, { mode: 0o600 });
    await chmod(filePath, 0o600);
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw new MySqlError(`Failed to write temporary credentials file: ${toErrorMessage(error)}`, {
      cause: error,
    });
  }

  let cleaned = false;
  return {
    path: filePath,
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
