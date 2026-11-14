import type { Config } from "../config.js";
import { MySqlError, toErrorMessage } from "../errors.js";
import type { Logger } from "../logger.js";
import { firstLines, spawnCollect } from "./process.js";

export interface DatabaseInfo {
  clientVersion: string;
  dumpVersion: string;
  serverVersion: string;
}

export interface DatabaseCheckOptions {
  config: Config;
  credentialsPath: string;
  logger: Logger;
}

export async function checkDatabase(options: DatabaseCheckOptions): Promise<DatabaseInfo> {
  const { config, credentialsPath, logger } = options;
  const { clientBinary, dumpBinary, database } = config.mysql;

  const pingArgs = [
    `--defaults-extra-file=${credentialsPath}`,
    `--database=${database}`,
    "--batch",
    "--skip-column-names",
    "--execute=SELECT VERSION()",
  ];

  try {
    const ping = await spawnCollect(clientBinary, pingArgs, { timeoutMs: 30_000 });
    if (ping.code !== 0) {
      const detail = firstLines(ping.stderr) || `client exited with code ${ping.code ?? "unknown"}`;
      throw new MySqlError(`MySQL connection or database access failed: ${detail}`);
    }

    const serverVersion = ping.stdout.trim().split(/\r?\n/)[0] ?? "unknown";

    const client = await spawnCollect(clientBinary, ["--version"], { timeoutMs: 10_000 });
    const dump = await spawnCollect(dumpBinary, ["--version"], { timeoutMs: 10_000 });

    if (dump.code !== 0) {
      const detail = firstLines(dump.stderr) || `exited with code ${dump.code ?? "unknown"}`;
      throw new MySqlError(`Cannot run dump binary ${dumpBinary}: ${detail}`);
    }

    const info: DatabaseInfo = {
      clientVersion: firstLines(client.stdout) || firstLines(client.stderr) || "unknown",
      dumpVersion: firstLines(dump.stdout) || firstLines(dump.stderr) || "unknown",
      serverVersion,
    };

    logger.info("MySQL preflight passed", {
      host: config.mysql.host,
      port: config.mysql.port,
      database,
      client: info.clientVersion,
      dump: info.dumpVersion,
      server: info.serverVersion,
    });

    return info;
  } catch (error) {
    if (error instanceof MySqlError) throw error;
    throw new MySqlError(`Failed to connect to MySQL: ${toErrorMessage(error)}`, { cause: error });
  }
}
