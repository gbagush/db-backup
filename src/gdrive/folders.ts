import { UploadError } from "../errors.js";
import type { Logger } from "../logger.js";
import type { DriveApi } from "./api.js";

export interface FolderResolverOptions {
  api: DriveApi;
  logger: Logger;
  baseFolderName: string;
  explicitFolderId?: string;
  dryRun?: boolean;
}

const FOLDER_MIME = "application/vnd.google-apps.folder";
const DRY_RUN_FOLDER_ID = "dry-run-folder";

export class FolderResolver {
  private readonly api: DriveApi;
  private readonly logger: Logger;
  private readonly baseFolderName: string;
  private readonly explicitFolderId: string | undefined;
  private readonly dryRun: boolean;
  private baseFolderId: string | null = null;
  private readonly databaseFolders = new Map<string, string>();

  constructor(options: FolderResolverOptions) {
    this.api = options.api;
    this.logger = options.logger;
    this.baseFolderName = options.baseFolderName;
    this.explicitFolderId = options.explicitFolderId || undefined;
    this.dryRun = options.dryRun ?? false;
  }

  async resolveBaseFolder(): Promise<string> {
    if (this.baseFolderId) return this.baseFolderId;

    if (this.explicitFolderId) {
      const folder = await this.api.getFile(this.explicitFolderId, "id,name,mimeType");
      if (folder.mimeType !== FOLDER_MIME) {
        throw new UploadError(
          `GDRIVE_FOLDER_ID ${this.explicitFolderId} is not a folder (mimeType=${folder.mimeType ?? "unknown"})`,
        );
      }
      this.logger.info("Using configured Drive folder", { id: folder.id, name: folder.name });
      this.baseFolderId = folder.id;
      return folder.id;
    }

    const existing = await this.api.findFolder(this.baseFolderName);
    if (existing) {
      this.logger.debug("Found existing base folder", { id: existing.id, name: existing.name });
      this.baseFolderId = existing.id;
      return existing.id;
    }

    if (this.dryRun) {
      this.logger.info("Dry-run: base folder does not exist yet and would be created", {
        name: this.baseFolderName,
      });
      this.baseFolderId = DRY_RUN_FOLDER_ID;
      return DRY_RUN_FOLDER_ID;
    }

    const created = await this.api.createFolder(this.baseFolderName);
    this.baseFolderId = created.id;
    return created.id;
  }

  async resolveDatabaseFolder(databaseName: string): Promise<string> {
    const cached = this.databaseFolders.get(databaseName);
    if (cached) return cached;

    const baseId = await this.resolveBaseFolder();
    if (baseId === DRY_RUN_FOLDER_ID) {
      this.databaseFolders.set(databaseName, DRY_RUN_FOLDER_ID);
      return DRY_RUN_FOLDER_ID;
    }

    const existing = await this.api.findFolder(databaseName, baseId);
    if (existing) {
      this.databaseFolders.set(databaseName, existing.id);
      this.logger.debug("Found existing database folder", {
        id: existing.id,
        database: databaseName,
      });
      return existing.id;
    }

    if (this.dryRun) {
      this.logger.info("Dry-run: database folder does not exist yet and would be created", {
        database: databaseName,
      });
      this.databaseFolders.set(databaseName, DRY_RUN_FOLDER_ID);
      return DRY_RUN_FOLDER_ID;
    }

    const created = await this.api.createFolder(databaseName, baseId);
    this.databaseFolders.set(databaseName, created.id);
    return created.id;
  }
}
