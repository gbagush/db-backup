export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

const MAX_OUTPUT = 256 * 1024;

export function spawnCollect(
  command: string,
  args: string[],
  options: { timeoutMs?: number; logLimit?: number } = {},
): Promise<CommandResult> {
  const limit = options.logLimit ?? MAX_OUTPUT;

  return new Promise((resolve, reject) => {
    const child = Bun.spawn({
      cmd: [command, ...args],
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const clamp = (value: string): string => (value.length > limit ? value.slice(0, limit) : value);

    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(error);
    };

    const stdoutPromise = Bun.readableStreamToText(child.stdout).catch(() => "");
    const stderrPromise = Bun.readableStreamToText(child.stderr).catch(() => "");

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 2_000);
        fail(new Error(`Command timed out after ${options.timeoutMs}ms: ${command}`));
      }, options.timeoutMs);
    }

    child.exited
      .then(async (code) => {
        const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
        finish({ code, stdout: clamp(stdout), stderr: clamp(stderr) });
      })
      .catch(fail);
  });
}

export function firstLines(value: string, count = 3): string {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, count)
    .join(" / ");
}
