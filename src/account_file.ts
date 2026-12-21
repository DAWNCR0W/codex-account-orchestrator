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
