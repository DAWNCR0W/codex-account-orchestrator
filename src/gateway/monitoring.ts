import type { IncomingMessage, ServerResponse } from "node:http";

import { readUsage } from "../usage";
import { AccountPool } from "./account_pool";
import { gatewayClientUrl, isLoopback, type GatewayConfig } from "./gateway_config";

interface ClientActivity {
  active: number;
}

export class GatewayMetrics {
  private readonly startedAtMs = Date.now();
  private readonly clients = new Map<string, ClientActivity>();
  private activeRequests = 0;
  private totalRequests = 0;
  private successfulRequests = 0;
  private failedRequests = 0;
  private lastRequestDurationMs: number | undefined;
  private lastSuccessfulRequestAtMs: number | undefined;
  private lastHealthCheckAtMs: number | undefined;

  requestStarted(clientId: string): number {
    const activity = this.clients.get(clientId) ?? { active: 0 };
    activity.active += 1;
    this.clients.set(clientId, activity);
    this.activeRequests += 1;
    this.totalRequests += 1;
    return Date.now();
  }

  requestFinished(clientId: string, status: number, startedAtMs: number, finished: boolean): void {
    const activity = this.clients.get(clientId);
    if (activity) {
      activity.active -= 1;
      if (activity.active <= 0) this.clients.delete(clientId);
    }
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    this.lastRequestDurationMs = Date.now() - startedAtMs;
    if (finished && status >= 200 && status < 400) {
      this.successfulRequests += 1;
      this.lastSuccessfulRequestAtMs = Date.now();
    } else {
      this.failedRequests += 1;
    }
  }

  healthChecked(): void {
    this.lastHealthCheckAtMs = Date.now();
  }

  snapshot(config: GatewayConfig): Record<string, unknown> {
    return {
      version: require("../../package.json").version,
      pid: process.pid,
      uptimeMs: Date.now() - this.startedAtMs,
      endpoint: gatewayClientUrl(config).slice("http://".length),
      remote: config.remote,
      transport: isLoopback(config.bindAddress) ? "loopback" : "private-network",
      clients: this.clients.size,
      activeRequests: this.activeRequests,
      totalRequests: this.totalRequests,
      successfulRequests: this.successfulRequests,
      failedRequests: this.failedRequests,
      lastRequestDurationMs: this.lastRequestDurationMs ?? null,
      lastSuccessfulRequestAtMs: this.lastSuccessfulRequestAtMs ?? null,
      lastHealthCheckAtMs: this.lastHealthCheckAtMs ?? null,
      configurationValid: true
    };
  }
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

export async function handleMonitoringRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pool: AccountPool,
  config: GatewayConfig,
  metrics: GatewayMetrics
): Promise<boolean> {
  if (!config.remote || req.method !== "GET" || !req.url) return false;
  const pathname = new URL(req.url, "http://localhost").pathname;
  if (pathname === "/ready") {
    const ready = pool.getAccounts().some((account) => account.cooldownUntilMs <= Date.now());
    json(res, ready ? 200 : 503, ready ? { status: "ready" } : { status: "unavailable", error: "no_available_accounts" });
    return true;
  }
  if (pathname === "/status") {
    json(res, 200, metrics.snapshot(config));
    return true;
  }
  if (pathname !== "/usage") return false;

  const accounts = await Promise.all(pool.getAccounts().map(async (account) => {
    const result = await readUsage(pool.getBaseDir(), account.name, { codex: "codex", timeoutMs: 15_000 });
    return {
      name: account.name,
      authentication: result.status === "ok" ? "authenticated"
        : result.status === "not-signed-in" ? "not-signed-in" : "unknown",
      availability: account.cooldownUntilMs <= Date.now() ? "ready" : "cooldown",
      ...result,
      observedAtMs: result.status === "ok" ? Date.now() : null,
      stale: result.status !== "ok"
    };
  }));
  json(res, 200, { accounts, lastUpdated: new Date().toISOString() });
  return true;
}
