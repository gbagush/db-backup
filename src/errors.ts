export type ExitCode = 0 | 1 | 2 | 3 | 4 | 5 | 7 | 130;

export class AppError extends Error {
  readonly exitCode: ExitCode;

  constructor(message: string, exitCode: ExitCode, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.exitCode = exitCode;
  }
}

export class ConfigError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 1, options);
  }
}

export class MySqlError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 2, options);
  }
}

export class DumpTimeoutError extends MySqlError {
  constructor(message = "Timed out waiting for mysqldump to finish") {
    super(message);
  }
}

export class DumpVerifyError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 3, options);
  }
}

export class UploadError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 4, options);
  }
}

export class AuthExpiredError extends UploadError {
  constructor(message = "Google OAuth refresh token is invalid or expired. Run `bun run auth` again.") {
    super(message);
  }
}

export class QuotaExceededError extends UploadError {
  constructor(message = "Google Drive storage quota exceeded") {
    super(message);
  }
}

export class LocalStorageError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 5, options);
  }
}

export class LockHeldError extends AppError {
  constructor(message: string) {
    super(message, 7);
  }
}

export class CancelledError extends AppError {
  constructor(message = "Cancelled by signal") {
    super(message, 130);
  }
}

export function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
