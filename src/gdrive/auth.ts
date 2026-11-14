import { OAuth2Client } from "google-auth-library";
import { AuthExpiredError, toErrorMessage } from "../errors.js";

export interface DriveAuthOptions {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export class DriveAuth {
  private readonly client: OAuth2Client;
  private accessToken: { token: string; expiresAt: number } | null = null;

  constructor(options: DriveAuthOptions) {
    this.client = new OAuth2Client({
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      redirectUri: "http://127.0.0.1:53682",
    });
    this.client.setCredentials({ refresh_token: options.refreshToken });
  }

  async getAccessToken(): Promise<string> {
    if (this.accessToken && this.accessToken.expiresAt > Date.now() + 60_000) {
      return this.accessToken.token;
    }

    try {
      const result = await this.client.getAccessToken();
      const token = result.token;
      if (!token) {
        throw new AuthExpiredError("Google did not return an access token");
      }
      const expiryDate = this.client.credentials.expiry_date;
      this.accessToken = {
        token,
        expiresAt: typeof expiryDate === "number" ? expiryDate : Date.now() + 50 * 60_000,
      };
      return token;
    } catch (error) {
      if (error instanceof AuthExpiredError) throw error;
      const message = toErrorMessage(error);
      if (/invalid_grant|invalid_client|unauthorized_client|invalid_request/i.test(message)) {
        throw new AuthExpiredError(
          `Google OAuth refresh failed (${message}). Run \`bun run auth\` to obtain a new refresh token.`,
        );
      }
      throw new AuthExpiredError(`Failed to refresh Google access token: ${message}`);
    }
  }
}

export function createDriveAuth(options: DriveAuthOptions): DriveAuth {
  return new DriveAuth(options);
}
