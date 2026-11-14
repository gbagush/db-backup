export type Which = (command: string) => string | null;

export const defaultWhich: Which = (command) => Bun.which(command);

export function resolveDumpBinary(configured: string, which: Which = defaultWhich): string {
  const trimmed = configured.trim();
  if (trimmed) return trimmed;
  return which("mariadb-dump") ?? which("mysqldump") ?? "mysqldump";
}

export function resolveClientBinary(configured: string, which: Which = defaultWhich): string {
  const trimmed = configured.trim();
  if (trimmed) return trimmed;
  return which("mariadb") ?? which("mysql") ?? "mysql";
}
