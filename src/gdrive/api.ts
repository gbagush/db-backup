import { AuthExpiredError, QuotaExceededError, toErrorMessage, UploadError } from "../errors.js";
import type { Logger } from "../logger.js";
import type { DriveAuth } from "./auth.js";

const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const FOLDER_MIME = "application/vnd.google-apps.folder";

export interface DriveFile {
  id: string;
  name: string;
  size?: string;
  md5Checksum?: string;
  createdTime?: string;
}

interface FilesListResponse {
  files?: DriveFile[];
  nextPageToken?: string;
}

export interface DriveApiOptions {
  auth: DriveAuth;
  logger: Logger;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class RetryableDriveError extends UploadError {
  constructor(message: string) {
    super(message);
  }
}

function quoteFileName(name: string): string {
  return name.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export class DriveApi {
  private readonly auth: DriveAuth;
  private readonly logger: Logger;

  constructor(options: DriveApiOptions) {
    this.auth = options.auth;
    this.logger = options.logger;
  }

  getToken(): Promise<string> {
    return this.auth.getAccessToken();
  }

  async fetchJson<T>(
    method: string,
    url: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
    maxAttempts = 4,
  ): Promise<T> {
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1));
      const token = await this.auth.getAccessToken();

      try {
        const response = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            ...(body !== undefined ? { "Content-Type": "application/json; charset=UTF-8" } : {}),
            ...extraHeaders,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(120_000),
          proxy: false,
        });

        const text = await response.text();
        const payload = text ? (JSON.parse(text) as unknown) : null;

        if (!response.ok) {
          this.throwForError(response.status, payload);
        }

        return payload as T;
      } catch (error) {
        if (error instanceof UploadError && !(error instanceof RetryableDriveError)) throw error;
        lastError = error;
        this.logger.warn("Drive request failed", {
          method,
          attempt,
          error: toErrorMessage(error),
        });
      }
    }

    throw new UploadError(
      `Drive request failed after ${maxAttempts} attempts: ${toErrorMessage(lastError)}`,
      { cause: lastError },
    );
  }

  private throwForError(status: number, payload: unknown): never {
    const detail = this.extractError(payload);
    if (status === 401) {
      throw new AuthExpiredError(`Drive request unauthorized: ${detail}`);
    }
    if (/accessNotConfigured|has not been used in project|is disabled/i.test(detail)) {
      throw new UploadError(
        `Google Drive API is not enabled for this OAuth project. Open ` +
          `https://console.cloud.google.com/apis/library/drive.googleapis.com, select the project, ` +
          `click Enable, wait a minute, then retry. (${detail})`,
      );
    }
    if (status === 403) {
      if (/storageQuotaExceeded|quotaExceeded/i.test(detail)) {
        throw new QuotaExceededError(`Google Drive quota exceeded: ${detail}`);
      }
      if (/insufficientPermissions|insufficientFilePermissions/i.test(detail)) {
        throw new UploadError(
          `Drive permission denied: ${detail}. Check that GDRIVE_SCOPE is ` +
            "https://www.googleapis.com/auth/drive.file and that the folder is accessible.",
        );
      }
      throw new UploadError(`Drive request forbidden: ${detail}`);
    }
    if (RETRYABLE_STATUS.has(status)) {
      throw new RetryableDriveError(`Drive request retryable failure ${status}: ${detail}`);
    }
    throw new UploadError(`Drive request failed (${status}): ${detail}`);
  }

  private extractError(payload: unknown): string {
    if (payload && typeof payload === "object") {
      const error = (payload as { error?: unknown }).error;
      if (error && typeof error === "object") {
        const err = error as { message?: string; errors?: Array<{ reason?: string; message?: string }> };
        const reasons = (err.errors ?? [])
          .map((item) => item.reason ?? item.message ?? "")
          .filter(Boolean)
          .join(", ");
        return [err.message, reasons].filter(Boolean).join(" | ") || "unknown error";
      }
      if (typeof error === "string") return error;
    }
    return "unknown error";
  }

  async getFile(fileId: string, fields = "id,name,mimeType,size,md5Checksum,createdTime"): Promise<DriveFile & { mimeType?: string }> {
    const url = `${DRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=${encodeURIComponent(fields)}`;
    return this.fetchJson("GET", url);
  }

  async findFolder(name: string, parentId?: string): Promise<DriveFile | null> {
    const parentClause = parentId ? ` and '${parentId}' in parents` : " and 'root' in parents";
    const q = `name='${quoteFileName(name)}' and mimeType='${FOLDER_MIME}' and trashed=false${parentClause}`;
    const url =
      `${DRIVE_API}/files?supportsAllDrives=true&includeItemsFromAllDrives=true&` +
      `fields=${encodeURIComponent("files(id,name,mimeType,createdTime),nextPageToken")}&` +
      `q=${encodeURIComponent(q)}`;
    const response = await this.fetchJson<FilesListResponse>("GET", url);
    return response.files?.[0] ?? null;
  }

  async createFolder(name: string, parentId?: string): Promise<DriveFile> {
    const url = `${DRIVE_API}/files?supportsAllDrives=true&fields=${encodeURIComponent("id,name,mimeType")}`;
    const body: Record<string, unknown> = {
      name,
      mimeType: FOLDER_MIME,
      ...(parentId ? { parents: [parentId] } : {}),
    };
    const folder = await this.fetchJson<DriveFile>("POST", url, body);
    this.logger.info("Created Drive folder", { name, id: folder.id, parentId: parentId ?? "root" });
    return folder;
  }

  async listFiles(folderId: string, fields = "files(id,name,size,md5Checksum,createdTime),nextPageToken"): Promise<DriveFile[]> {
    const files: DriveFile[] = [];
    let pageToken: string | undefined;

    do {
      const params = new URLSearchParams({
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
        fields,
        orderBy: "createdTime desc",
        pageSize: "1000",
        q: `'${folderId}' in parents and trashed=false`,
      });
      if (pageToken) params.set("pageToken", pageToken);

      const response = await this.fetchJson<FilesListResponse>(
        "GET",
        `${DRIVE_API}/files?${params.toString()}`,
      );
      files.push(...(response.files ?? []));
      pageToken = response.nextPageToken;
    } while (pageToken);

    return files;
  }

  async deleteFile(fileId: string): Promise<void> {
    const url = `${DRIVE_API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`;
    await this.fetchJson<undefined>("DELETE", url);
    this.logger.info("Deleted Drive file", { fileId });
  }

  getUploadEndpoint(): string {
    return `${DRIVE_UPLOAD_API}/files`;
  }
}
