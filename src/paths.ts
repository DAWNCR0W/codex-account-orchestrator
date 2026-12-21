import fs from "node:fs";
import os from "os";
import path from "path";

import { ACCOUNT_STATUS_FILE_NAME, REGISTRY_FILE_NAME } from "./constants";

export function getBaseDir(dataDir?: string): string {
  if (dataDir !== undefined) {
    if (!dataDir.trim()) throw new Error("Data directory cannot be empty.");
    return path.resolve(dataDir);
  }

  return path.join(os.homedir(), ".codex-account-orchestrator");
}

export function getAccountDir(baseDir: string, accountName: string): string {
  return path.join(baseDir, accountName);
}

/** A missing directory can be created. An existing one must belong to this exact name. */
export function isAccountPathUsable(directory: string): boolean {
  const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!entry) return true;
  // The native resolver returns the actual spelling on case-insensitive macOS volumes.
  return entry.isDirectory() && path.basename(fs.realpathSync.native(directory)) === path.basename(directory);
}

export function assertAccountPath(directory: string): void {
  if (!isAccountPathUsable(directory)) {
    throw new Error("Expected a real account directory with matching capitalization at " + directory);
  }
}

export function getRegistryPath(baseDir: string): string {
  return path.join(baseDir, REGISTRY_FILE_NAME);
}

export function getAccountStatusPath(baseDir: string): string {
  return path.join(baseDir, ACCOUNT_STATUS_FILE_NAME);
}
