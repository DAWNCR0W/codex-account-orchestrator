import fs from "node:fs";
import path from "node:path";
import { AUTH_FILE_NAME } from "./constants";
import { isRecord } from "./local_files";

export interface AccountFile {
  OPENAI_API_KEY?: unknown;
  tokens: {
    access_token: string;
    refresh_token?: string | null;
    id_token?: string | null;
    account_id?: string | null;
  };
  last_refresh?: string | null;
}

/** Validate the local file shape only. An access token may still be expired. */
export function isAccountFile(value: unknown): value is AccountFile {
  if (!isRecord(value) || !isRecord(value.tokens)) {
    return false;
  }
  const tokens = value.tokens;
  return typeof tokens.access_token === "string" && tokens.access_token.trim().length > 0 &&
    [tokens.refresh_token, tokens.id_token, tokens.account_id, value.last_refresh].every(
      (field) => field == null || typeof field === "string"
    );
}

export function readAccountFile(accountDir: string): AccountFile | undefined {
  try {
    const data: unknown = JSON.parse(fs.readFileSync(path.join(accountDir, AUTH_FILE_NAME), "utf8"));
    return isAccountFile(data) ? data : undefined;
  } catch {
    return undefined;
  }
}
