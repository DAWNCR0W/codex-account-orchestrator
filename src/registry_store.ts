import { readMetadata, writeJsonFile } from "./local_files";
import { getRegistryPath } from "./paths";

export interface Registry {
  default_account: string | null;
  accounts: string[];
}

export function loadRegistry(baseDir: string, onInvalid?: (name: string) => void): Registry {
  const parsed = readMetadata(getRegistryPath(baseDir), (data) => {
    if (!Array.isArray(data.accounts)) return false;
    const accounts = normalizeAccounts(data.accounts);
    if (accounts.length !== data.accounts.length) return "partial";
    if (data.default_account != null &&
        (typeof data.default_account !== "string" || !accounts.includes(data.default_account.trim()))) {
      return "partial";
    }
    return true;
  }, onInvalid);
  const accounts = normalizeAccounts(parsed.accounts);
  const defaultAccount =
    typeof parsed.default_account === "string" ? parsed.default_account.trim() : null;
  const normalizedDefault = defaultAccount && accounts.includes(defaultAccount)
    ? defaultAccount
    : accounts[0] ?? null;

  return {
    default_account: normalizedDefault,
    accounts
  };
}

export function saveRegistry(baseDir: string, registry: Registry): void {
  writeJsonFile(getRegistryPath(baseDir), registry);
}

function normalizeAccounts(accounts: unknown): string[] {
  if (!Array.isArray(accounts)) {
    return [];
  }

  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const entry of accounts) {
    if (typeof entry !== "string") {
      continue;
    }

    const trimmed = entry.trim();

    if (trimmed.length === 0) {
      continue;
    }

    if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
      continue;
    }

    if (seen.has(trimmed)) {
      continue;
    }

    seen.add(trimmed);
    normalized.push(trimmed);
  }

  return normalized;
}
