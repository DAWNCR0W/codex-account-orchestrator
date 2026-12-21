import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { GatewayClientConfig, GatewayConfig } from "./gateway_config";

export function createClientToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashClientToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function makeClientConfig(id: string, token: string, allowedIps: string[]): GatewayClientConfig {
  return { id, tokenHash: hashClientToken(token), allowedIps: [...allowedIps] };
}

function normalizeIp(value: string): string {
  let host = value.trim().replace(/^\[|\]$/g, "");
  if (host.startsWith("::ffff:") && isIP(host.slice(7)) === 4) host = host.slice(7);
  return host;
}

function requestIp(req: IncomingMessage, config: GatewayConfig): string {
  const socket = normalizeIp(req.socket.remoteAddress ?? "");
  if (!config.trustForwardedFor) return socket;
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded !== "string" || !forwarded.trim()) return socket;
  const candidate = normalizeIp(forwarded.split(",")[0] ?? "");
  return isIP(candidate) ? candidate : "";
}

function matchesToken(client: GatewayClientConfig, token: string): boolean {
  const expected = Buffer.from(client.tokenHash, "hex");
  const actual = Buffer.from(hashClientToken(token), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function deny(res: ServerResponse, status: number, error: string): undefined {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "cache-control": "no-store",
    connection: "close"
  };
  if (status === 401) headers["www-authenticate"] = "Bearer";
  res.writeHead(status, headers);
  res.end(JSON.stringify({ error }));
  return undefined;
}

/** Returns the authenticated client ID, or undefined after sending an error. */
export function authorizeGatewayRequest(
  req: IncomingMessage,
  res: ServerResponse,
  config: GatewayConfig
): string | undefined {
  if (!config.remote) return "local";
  if (req.headers.origin || req.headers.cookie || req.headers["sec-fetch-site"]) {
    return deny(res, 403, "browser_request_forbidden");
  }

  const authorization = req.headers.authorization;
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
    return deny(res, 401, "unauthorized");
  }
  const token = authorization.slice("Bearer ".length);
  if (!token) return deny(res, 401, "unauthorized");

  const ip = requestIp(req, config);
  if (!ip) return deny(res, 403, "client_not_authorized");
  const client = (config.clients ?? []).find((entry) => !entry.revoked && matchesToken(entry, token));
  if (!client) return deny(res, 401, "unauthorized");
  if (client.allowedIps.length > 0 &&
      !client.allowedIps.some((allowed) => normalizeIp(allowed) === ip)) {
    return deny(res, 403, "client_not_authorized");
  }
  return client.id;
}
