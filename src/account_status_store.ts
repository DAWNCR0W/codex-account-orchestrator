import { withMetadataLock } from "./metadata_lock";
import { isRecord, readMetadata, writeJsonFile } from "./local_files";
import { getAccountStatusPath } from "./paths";
import { parseUsage, type UsageSample } from "./usage";

export interface AccountStatus {
  lastAttemptAtMs?: number;
  lastSuccessAtMs?: number;
  lastQuotaAtMs?: number;
  cooldownUntilMs?: number;
  consecutiveFailures?: number;
  lastError?: string;
  usage?: UsageSample;
}

export interface AccountStatusRegistry {
  statuses: Record<string, AccountStatus>;
}

function sanitizeTimestamp(value: unknown): number | undefined {
  if (typeof value !== "number" || value < 1 || !Number.isFinite(new Date(value).getTime())) {
    return undefined;
  }

  return Math.floor(value);
}

function sanitizeCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }

  return Math.floor(value);
}

function sanitizeUsage(value: unknown): UsageSample | undefined {
  if (!isRecord(value) || !Array.isArray(value.windows)) return undefined;
  const observedAtMs = sanitizeTimestamp(value.observedAtMs);
  if (observedAtMs === undefined) return undefined;

  const limits: Record<string, unknown> = {};
  for (const window of value.windows) {
    if (!isRecord(window) || (window.kind !== "primary" && window.kind !== "secondary")) {
      return undefined;
    }
    if (limits[window.kind] !== undefined) return undefined;
    limits[window.kind] = window;
  }

  const parsed = parseUsage({ rateLimits: limits });
  if (parsed.status !== "ok") return undefined;
  return { windows: parsed.windows, observedAtMs };
}

function sanitizeStatus(status: AccountStatus | undefined): AccountStatus {
  if (!status) {
    return {};
  }

  const lastAttemptAtMs = sanitizeTimestamp(status.lastAttemptAtMs);
  const lastSuccessAtMs = sanitizeTimestamp(status.lastSuccessAtMs);
  const lastQuotaAtMs = sanitizeTimestamp(status.lastQuotaAtMs);
  const cooldownUntilMs = sanitizeTimestamp(status.cooldownUntilMs);
  const consecutiveFailures = sanitizeCount(status.consecutiveFailures);
  const lastError =
    typeof status.lastError === "string" && status.lastError.trim().length > 0
      ? status.lastError.trim()
      : undefined;
  const usage = sanitizeUsage(status.usage);

  return {
    lastAttemptAtMs,
    lastSuccessAtMs,
    lastQuotaAtMs,
    cooldownUntilMs,
    consecutiveFailures,
    lastError,
    ...(usage ? { usage } : {})
  };
}

function normalizeStatuses(statuses: unknown): Record<string, AccountStatus> {
  const normalized: Record<string, AccountStatus> = Object.create(null);
  if (!isRecord(statuses)) {
    return normalized;
  }

  for (const [name, status] of Object.entries(statuses)) {
    const trimmedName = name.trim();
    if (!trimmedName || !isRecord(status)) {
      continue;
    }

    normalized[trimmedName] = sanitizeStatus(status);
  }

  return normalized;
}

function validStatusEntries(data: Record<string, unknown>): boolean | "partial" {
  if (!isRecord(data.statuses)) return false;
  for (const [name, value] of Object.entries(data.statuses)) {
    if (!name.trim() || !isRecord(value)) return "partial";
    if (value.usage != null && sanitizeUsage(value.usage) === undefined) return "partial";
    const sanitized = sanitizeStatus(value);
    for (const [field, valid] of Object.entries(sanitized)) {
      if (value[field] != null && valid === undefined) return "partial";
    }
  }
  return true;
}

/**
 * Preserve usable entries from a partially damaged registry. Missing or
 * unreadable JSON contributes no statuses.
 */
export function loadAccountStatusRegistry(
  baseDir: string,
  onInvalid?: (name: string) => void
): AccountStatusRegistry {
  const parsed = readMetadata(getAccountStatusPath(baseDir), validStatusEntries, onInvalid);
  return { statuses: normalizeStatuses(parsed.statuses) };
}

export function loadAccountStatuses(baseDir: string): Record<string, AccountStatus> {
  const registry = loadAccountStatusRegistry(baseDir);
  return { ...registry.statuses };
}

function saveAccountStatusRegistry(baseDir: string, registry: AccountStatusRegistry): void {
  writeJsonFile(getAccountStatusPath(baseDir), registry);
}

export function getAccountStatus(baseDir: string, accountName: string): AccountStatus | undefined {
  const registry = loadAccountStatusRegistry(baseDir);
  return registry.statuses[accountName];
}

/**
 * Updates the stored status for a single account using a functional updater
 * to avoid accidental partial writes.
 */
export function updateAccountStatus(
  baseDir: string,
  accountName: string,
  updater: (previous: AccountStatus) => AccountStatus
): AccountStatus {
  return withMetadataLock(getAccountStatusPath(baseDir), () => {
    const registry = loadAccountStatusRegistry(baseDir);
    const previous = sanitizeStatus(registry.statuses[accountName]);
    const next = sanitizeStatus(updater(previous));

    registry.statuses[accountName] = next;
    saveAccountStatusRegistry(baseDir, registry);

    return next;
  });
}

export function deleteAccountStatus(baseDir: string, accountName: string): void {
  return withMetadataLock(getAccountStatusPath(baseDir), () => {
    const registry = loadAccountStatusRegistry(baseDir);

    if (!(accountName in registry.statuses)) {
      return;
    }

    delete registry.statuses[accountName];
    saveAccountStatusRegistry(baseDir, registry);
  });
}
