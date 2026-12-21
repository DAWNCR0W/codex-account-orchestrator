export const REGISTRY_FILE_NAME = "registry.json";
export const AUTH_FILE_NAME = "auth.json";
export const ACCOUNT_STATUS_FILE_NAME = "account_status.json";

export const DEFAULT_CONFIG_TOML = [
  "# Codex config for this account",
  "cli_auth_credentials_store = \"file\"",
  "forced_login_method = \"chatgpt\"",
  ""
].join("\n");

// Generic words such as "exceeded" occur in unrelated failures. Replaying a command
// after those failures can repeat work that has already completed.
export const QUOTA_ERROR_PATTERNS: RegExp[] = [
  /\busage_limit_reached\b/i,
  /\b(?:hit|reached|exceeded) (?:your |the )?usage limit\b/i,
  /\busage limit (?:has been )?(?:reached|exceeded)\b/i,
  /\binsufficient(?:\s+|_)(?:credits|quota)\b/i,
  /\bcredits?\s+exhausted\b/i,
  /\bexceeded your (?:current )?quota\b/i
];

export const MAX_CAPTURED_LINES = 200;
export const MAX_CAPTURED_CHARS = 64 * 1024;
