import { isIPv4, isIPv6 } from "node:net";
import { isRecord, readMetadata, writeJsonFile } from "../local_files";
import { getBaseDir } from "../paths";
import path from "path";

export interface GatewayClientConfig {
  id: string;
  tokenHash: string;
  allowedIps: string[];
  revoked?: boolean;
}

export interface GatewayConfig {
  bindAddress: string;
  port: number;
  baseUrl: string;
  balanced: boolean;
  codex: string;
  usageRefreshMs: number;
  usageTimeoutMs: number;
  oauthClientId: string;
  cooldownSeconds: number;
  maxRetryPasses: number;
  requestTimeoutMs: number;
  maxRequestBytes: number;
  upstreamMaxRetries: number;
  upstreamRetryBaseMs: number;
  upstreamRetryMaxMs: number;
  upstreamRetryJitterMs: number;
  overrideAuth: boolean;
  remote: boolean;
  clients: GatewayClientConfig[];
  maxConnections: number;
  trustForwardedFor: boolean;
}

const DEFAULT_CONFIG: GatewayConfig = {
  bindAddress: "127.0.0.1",
  port: 4319,
  baseUrl: "https://chatgpt.com/backend-api/codex",
  balanced: false,
  codex: "codex",
  usageRefreshMs: 0,
  usageTimeoutMs: 15_000,
  oauthClientId: "app_EMoamEEZ73f0CkXaXp7hrann",
  cooldownSeconds: 900,
  maxRetryPasses: 1,
  requestTimeoutMs: 120_000,
  maxRequestBytes: 64 * 1024 * 1024,
  upstreamMaxRetries: 2,
  upstreamRetryBaseMs: 200,
  upstreamRetryMaxMs: 2_000,
  upstreamRetryJitterMs: 120,
  overrideAuth: true,
  remote: false,
  clients: [],
  maxConnections: 32,
  trustForwardedFor: false
};

export function resolveGatewayConfig(overrides: Partial<GatewayConfig>): GatewayConfig {
  const merged: GatewayConfig = {
    ...DEFAULT_CONFIG,
    ...overrides
  };

  return sanitizeGatewayConfig(merged);
}

export function getGatewayConfigPath(baseDir = getBaseDir()): string {
  return path.join(baseDir, "gateway.json");
}

export function loadGatewayConfig(baseDir = getBaseDir()): Partial<GatewayConfig> {
  // Damaged settings must not silently change the upstream or authorization mode.
  return readMetadata(getGatewayConfigPath(baseDir), validSavedSettings, () => {
    throw new Error("Invalid gateway.json. Correct the saved settings before using the gateway.");
  });
}

function validSavedSettings(data: Record<string, unknown>): boolean {
  return Object.entries(DEFAULT_CONFIG).every(([key, fallback]) => {
    if (!Object.hasOwn(data, key)) return true;
    const value = data[key];
    if (typeof value !== typeof fallback) return false;
    if (key === "clients") return validClients(value);
    if (typeof value === "string") return value.trim().length > 0;
    if (typeof value !== "number") return true;
    const min = key === "requestTimeoutMs" || key === "usageTimeoutMs"
      ? 1000
      : key === "port" || key === "maxRequestBytes" || key === "maxConnections" ? 1 : 0;
    return Number.isInteger(value) && value >= min && value <= (key === "port" ? 65_535 : 2_147_483_647);
  });
}

export function saveGatewayConfig(config: Partial<GatewayConfig>, baseDir = getBaseDir()): void {
  writeJsonFile(getGatewayConfigPath(baseDir), config);
}

export function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "[::1]" ||
    (isIPv4(host) && host.startsWith("127."));
}

function isPrivateIPv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [first = 0, second = 0] = parts;
  return first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 100 && second >= 64 && second <= 127);
}

function isPrivateIPv6(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, "").split("%")[0]!;
  return isIPv6(normalized) && (/^f[cd]/i.test(normalized) || /^fe[89ab]/i.test(normalized));
}

function isRestrictedAddress(host: string): boolean {
  const unbracketed = host.replace(/^\[|\]$/g, "");
  return isLoopback(host) || (isIPv4(host) && isPrivateIPv4(host)) ||
    (isIPv6(unbracketed) && isPrivateIPv6(unbracketed));
}

function validIp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const host = value.replace(/^\[|\]$/g, "");
  return (isIPv4(host) || isIPv6(host)) && isRestrictedAddress(host);
}

function validClients(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(entry.id) ||
        typeof entry.tokenHash !== "string" || !/^[a-f0-9]{64}$/.test(entry.tokenHash) ||
        !Array.isArray(entry.allowedIps) || !entry.allowedIps.every(validIp) ||
        (entry.revoked !== undefined && typeof entry.revoked !== "boolean") || ids.has(entry.id)) return false;
    ids.add(entry.id);
  }
  return true;
}

export function validateBaseUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Invalid gateway URL.");
  }
  if (url.username || url.password || /[?#]/.test(url.href) ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && isRestrictedAddress(url.hostname)))) {
    throw new Error("Expected HTTPS or private-network HTTP without credentials, query or fragment.");
  }
  return url.toString().replace(/\/$/, "");
}

export function gatewayClientUrl(config: GatewayConfig): string {
  const host = isIPv6(config.bindAddress) ? `[${config.bindAddress}]` : config.bindAddress;
  return `http://${host}:${config.port}`;
}

function sanitizeGatewayConfig(config: GatewayConfig): GatewayConfig {
  const bind = normalizeString(config.bindAddress, DEFAULT_CONFIG.bindAddress);
  const remote = typeof config.remote === "boolean" ? config.remote : DEFAULT_CONFIG.remote;
  if (!remote && !isLoopback(bind)) {
    throw new Error("Gateway bind address must be a loopback address or localhost.");
  }
  if (remote && !isRestrictedAddress(bind)) {
    throw new Error("Remote gateway bind address must be a loopback or private network address.");
  }
  const safePort = clampInt(config.port, DEFAULT_CONFIG.port, 1, 65_535);
  const baseUrl = validateBaseUrl(normalizeString(config.baseUrl, DEFAULT_CONFIG.baseUrl));
  const balanced = typeof config.balanced === "boolean" ? config.balanced : DEFAULT_CONFIG.balanced;
  const codex = normalizeString(config.codex, DEFAULT_CONFIG.codex);
  const usageRefreshMs = clampInt(config.usageRefreshMs, DEFAULT_CONFIG.usageRefreshMs, 0);
  const usageTimeoutMs = clampInt(config.usageTimeoutMs, DEFAULT_CONFIG.usageTimeoutMs, 1000);
  const upstream = new URL(baseUrl);
  // Private transport for a CAO client does not change the upstream HTTPS requirement.
  if (upstream.protocol === "http:" && !isLoopback(upstream.hostname)) {
    throw new Error("Upstream URLs require HTTPS except on loopback.");
  }
  const listener = isIPv6(bind) ? `[${bind}]` : bind;
  const aliases = ["localhost", "127.0.0.1", "[::1]"];
  const sameHost = listener === upstream.hostname ||
    (aliases.includes(listener) && aliases.includes(upstream.hostname) &&
      (listener === "localhost" || upstream.hostname === "localhost"));
  if (upstream.protocol === "http:" && Number(upstream.port || 80) === safePort && sameHost) {
    throw new Error("The upstream URL points back to the gateway listener. Choose a different address or port.");
  }
  const safeCooldown = clampInt(config.cooldownSeconds, DEFAULT_CONFIG.cooldownSeconds, 0);
  const safeMaxPasses = clampInt(config.maxRetryPasses, DEFAULT_CONFIG.maxRetryPasses, 0);
  const safeTimeout = clampInt(config.requestTimeoutMs, DEFAULT_CONFIG.requestTimeoutMs, 1000);
  const safeUpstreamRetries = clampInt(
    config.upstreamMaxRetries,
    DEFAULT_CONFIG.upstreamMaxRetries,
    0
  );
  const safeRetryBase = clampInt(
    config.upstreamRetryBaseMs,
    DEFAULT_CONFIG.upstreamRetryBaseMs,
    0
  );
  const safeRetryMax = clampInt(
    config.upstreamRetryMaxMs,
    DEFAULT_CONFIG.upstreamRetryMaxMs,
    safeRetryBase
  );
  const safeRetryJitter = clampInt(
    config.upstreamRetryJitterMs,
    DEFAULT_CONFIG.upstreamRetryJitterMs,
    0
  );
  const overrideAuth = typeof config.overrideAuth === "boolean" ? config.overrideAuth : DEFAULT_CONFIG.overrideAuth;
  const clientConfigs = config.clients ?? DEFAULT_CONFIG.clients;
  if (!validClients(clientConfigs)) throw new Error("Invalid gateway client configuration.");
  const clients = clientConfigs.map((client) => ({
    id: client.id,
    tokenHash: client.tokenHash,
    allowedIps: [...client.allowedIps],
    ...(client.revoked ? { revoked: true } : {})
  }));
  if (!remote && clients.length > 0) throw new Error("Gateway clients require explicit remote mode.");
  if (remote && !overrideAuth) throw new Error("Remote gateway requires the default Authorization override.");
  if (balanced && !overrideAuth) {
    throw new Error("Balanced mode requires the default Authorization override.");
  }

  return {
    bindAddress: bind.replace(/^\[|\]$/g, ""),
    port: safePort,
    baseUrl,
    balanced,
    codex,
    usageRefreshMs,
    usageTimeoutMs,
    oauthClientId: normalizeString(config.oauthClientId, DEFAULT_CONFIG.oauthClientId),
    cooldownSeconds: safeCooldown,
    maxRetryPasses: safeMaxPasses,
    requestTimeoutMs: safeTimeout,
    maxRequestBytes: clampInt(config.maxRequestBytes, DEFAULT_CONFIG.maxRequestBytes, 1),
    upstreamMaxRetries: safeUpstreamRetries,
    upstreamRetryBaseMs: safeRetryBase,
    upstreamRetryMaxMs: safeRetryMax,
    upstreamRetryJitterMs: safeRetryJitter,
    overrideAuth,
    remote,
    clients,
    maxConnections: clampInt(config.maxConnections, DEFAULT_CONFIG.maxConnections, 1),
    trustForwardedFor: typeof config.trustForwardedFor === "boolean"
      ? config.trustForwardedFor
      : DEFAULT_CONFIG.trustForwardedFor
  };
}

function normalizeString(value: unknown, fallback: string): string {
  if (typeof value !== "string") {
    return fallback;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max = 2_147_483_647
): number {
  const number = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}
