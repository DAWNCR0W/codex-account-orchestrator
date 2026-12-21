import fs from "fs";
import path from "path";

import { deleteAccountStatus, updateAccountStatus } from "./account_status_store";
import { DEFAULT_CONFIG_TOML } from "./constants";
import { withMetadataLock } from "./metadata_lock";
import { assertAccountPath, getAccountDir, getRegistryPath } from "./paths";
import { loadRegistry, Registry, saveRegistry } from "./registry_store";

export function validateAccountName(name: string): string {
  const trimmed = name.trim();

  if (trimmed.length === 0) {
    throw new Error("Account name cannot be empty.");
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    throw new Error("Account name must use letters, numbers, underscores, or hyphens only.");
  }

  return trimmed;
}

export function ensureAccountDir(baseDir: string, accountName: string): string {
  const accountDir = getAccountDir(baseDir, validateAccountName(accountName));
  assertAccountPath(accountDir);

  if (!fs.existsSync(accountDir)) {
    fs.mkdirSync(accountDir, { recursive: true, mode: 0o700 });
  }

  return accountDir;
}

export function ensureAccountConfig(accountDir: string): void {
  const configPath = path.join(accountDir, "config.toml");

  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, DEFAULT_CONFIG_TOML, { flag: "wx", mode: 0o600 });
  }
}

export function addAccount(baseDir: string, accountName: string): Registry {
  const normalizedName = validateAccountName(accountName);
  return withMetadataLock(getRegistryPath(baseDir), () => {
    const registry = loadRegistry(baseDir);

    ensureAccountConfig(ensureAccountDir(baseDir, normalizedName));

    if (!registry.accounts.includes(normalizedName)) {
      registry.accounts.push(normalizedName);
    }

    if (!registry.default_account) {
      registry.default_account = normalizedName;
    }

    updateAccountStatus(baseDir, normalizedName, (previous) => previous);
    saveRegistry(baseDir, registry);

    return registry;
  });
}

export function setDefaultAccount(baseDir: string, accountName: string): Registry {
  const normalizedName = validateAccountName(accountName);
  return withMetadataLock(getRegistryPath(baseDir), () => {
    const registry = loadRegistry(baseDir);

    if (!registry.accounts.includes(normalizedName)) {
      throw new Error(`Account not found: ${normalizedName}`);
    }

    registry.default_account = normalizedName;
    saveRegistry(baseDir, registry);

    return registry;
  });
}

function assertRemovableDirectory(baseDir: string, name: string, accounts: string[]): void {
  const directory = getAccountDir(baseDir, name);
  assertAccountPath(directory);
  if (!fs.existsSync(directory)) return;

  // Older registries may have multiple names for one case-insensitive directory.
  const actual = fs.realpathSync.native(directory);
  for (const other of accounts) {
    if (other === name || other.toLowerCase() !== name.toLowerCase()) continue;
    const candidate = getAccountDir(baseDir, other);
    if (fs.existsSync(candidate) && fs.realpathSync.native(candidate) === actual) {
      throw new Error("Account directory is shared with " + other + ". Use --keep-files to remove only the entry.");
    }
  }
}

export function removeAccount(
  baseDir: string,
  accountName: string,
  removeFiles: boolean
): Registry {
  const normalizedName = validateAccountName(accountName);
  return withMetadataLock(getRegistryPath(baseDir), () => {
    const registry = loadRegistry(baseDir);
    const index = registry.accounts.indexOf(normalizedName);

    if (index === -1) {
      throw new Error(`Account not found: ${normalizedName}`);
    }

    if (removeFiles) assertRemovableDirectory(baseDir, normalizedName, registry.accounts);
    registry.accounts.splice(index, 1);

    if (registry.default_account === normalizedName) {
      registry.default_account = registry.accounts[0] ?? null;
    }

    saveRegistry(baseDir, registry);

    if (removeFiles) fs.rmSync(getAccountDir(baseDir, normalizedName), { recursive: true, force: true });

    deleteAccountStatus(baseDir, normalizedName);

    return registry;
  });
}

export function getAccountOrder(registry: Registry): string[] {
  if (registry.accounts.length === 0) {
    return [];
  }

  const defaultName = registry.default_account;

  if (!defaultName) {
    return [...registry.accounts];
  }

  const rest = registry.accounts.filter((name) => name !== defaultName);
  return [defaultName, ...rest];
}
