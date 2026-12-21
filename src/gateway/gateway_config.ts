import { isIPv4 } from "node:net";
import { readMetadata, writeJsonFile } from "../local_files";
import { getBaseDir } from "../paths";
import path from "path";

export interface GatewayConfig {
  bindAddress: string;
  port: number;
  baseUrl: string;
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
}

const DEFAULT_CONFIG: GatewayConfig = {
  bindAddress: "127.0.0.1",
  port: 4319,
  baseUrl: "https://chatgpt.com/backend-api/codex",
  oauthClientId: "app_EMoamEEZ73f0CkXaXp7hrann",
  cooldownSeconds: 900,
  maxRetryPasses: 1,
  requestTimeoutMs: 120_000,
  maxRequestBytes: 64 * 1024 * 1024,
  upstreamMaxRetries: 2,
  upstreamRetryBaseMs: 200,
  upstreamRetryMaxMs: 2_000,
  upstreamRetryJitterMs: 120,
  overrideAuth: true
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
    if (typeof value === "string") return value.trim().length > 0;
    if (typeof value !== "number") return true;
    const min = key === "requestTimeoutMs" ? 1000 : key === "port" || key === "maxRequestBytes" ? 1 : 0;
    return Number.isInteger(value) && value >= min && value <= (key === "port" ? 65_535 : 2_147_483_647);
  });
}

export function saveGatewayConfig(config: Partial<GatewayConfig>, baseDir = getBaseDir()): void {
  writeJsonFile(getGatewayConfigPath(baseDir), config);
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "[::1]" ||
    (isIPv4(host) && host.startsWith("127."));
}

export function validateBaseUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Invalid gateway URL.");
  }
  if (url.username || url.password || /[?#]/.test(url.href) ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname)))) {
    throw new Error("Expected HTTPS or loopback HTTP without credentials, query or fragment.");
  }
  return url.toString().replace(/\/$/, "");
}

export function gatewayClientUrl(config: GatewayConfig): string {
  const host = config.bindAddress === "::1" ? "[::1]" : config.bindAddress;
  return `http://${host}:${config.port}`;
}

function sanitizeGatewayConfig(config: GatewayConfig): GatewayConfig {
  // The local listener has no client authentication.
  const bind = normalizeString(config.bindAddress, DEFAULT_CONFIG.bindAddress);
  if (!isLoopback(bind)) {
    throw new Error("Gateway bind address must be a loopback address or localhost.");
  }
  const safePort = clampInt(config.port, DEFAULT_CONFIG.port, 1, 65_535);
  const baseUrl = validateBaseUrl(normalizeString(config.baseUrl, DEFAULT_CONFIG.baseUrl));
  const upstream = new URL(baseUrl);
  const listener = bind === "::1" ? "[::1]" : bind;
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

  return {
    bindAddress: bind === "[::1]" ? "::1" : bind,
    port: safePort,
    baseUrl,
    oauthClientId: normalizeString(config.oauthClientId, DEFAULT_CONFIG.oauthClientId),
    cooldownSeconds: safeCooldown,
    maxRetryPasses: safeMaxPasses,
    requestTimeoutMs: safeTimeout,
    maxRequestBytes: clampInt(config.maxRequestBytes, DEFAULT_CONFIG.maxRequestBytes, 1),
    upstreamMaxRetries: safeUpstreamRetries,
    upstreamRetryBaseMs: safeRetryBase,
    upstreamRetryMaxMs: safeRetryMax,
    upstreamRetryJitterMs: safeRetryJitter,
    overrideAuth: typeof config.overrideAuth === "boolean" ? config.overrideAuth : DEFAULT_CONFIG.overrideAuth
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
