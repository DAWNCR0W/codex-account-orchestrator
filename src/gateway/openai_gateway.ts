import { IncomingMessage, ServerResponse } from "http";
import { URL } from "url";

import { AccountPool, AccountState } from "./account_pool";
import { GatewayConfig } from "./gateway_config";
import { connectionHeaders, readBody, readErrorText, streamResponse } from "./http_transport";
import { TokenPair, deriveTokenDetails } from "./token_utils";

const TOKEN_REFRESH_BUFFER_SECONDS = 90;

export class OpenAiGateway {
  private readonly pool: AccountPool;
  private readonly config: GatewayConfig;
  private readonly inFlightRefresh = new Map<string, Promise<TokenPair>>();

  constructor(pool: AccountPool, config: GatewayConfig) {
    this.pool = pool;
    this.config = config;
  }

  async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!req.url) {
      res.writeHead(400).end("Missing URL");
      return;
    }

    const url = new URL(req.url, "http://localhost");
    const clientAbort = new AbortController();
    const abortHandler = () => clientAbort.abort();
    req.once("aborted", abortHandler);
    res.once("close", () => { if (!res.writableFinished) abortHandler(); });

    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    const body = await readBody(req, this.config.maxRequestBytes);
    if (!body) {
      req.resume();
      res.writeHead(413, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ error: "request_too_large" }));
      return;
    }
    if (body.length && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unexpected_request_body" }));
      return;
    }
    if (process.env.CAO_DEBUG_HEADERS === "1") {
      process.stdout.write(`Gateway: request body length: ${body.length} bytes\n`);
    }
    const sessionKey = resolveSessionKey(req);

    if (clientAbort.signal.aborted || req.aborted) {
      return;
    }

    const excluded = new Set<string>();
    let attempts = 0;

    while (attempts < this.config.maxRetryPasses + this.pool.getAccounts().length) {
      if (clientAbort.signal.aborted) {
        return;
      }
      attempts += 1;

      const selected = await this.selectAccount(sessionKey, excluded);
      if (clientAbort.signal.aborted) return;
      if (!selected) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "all_accounts_exhausted" }));
        return;
      }

      process.stdout.write(
        `Gateway: ${req.method ?? "REQ"} -> ${selected.name}\n`
      );

      if (this.config.overrideAuth) this.pool.markAttempt(selected);
      const response = await this.forwardRequest(selected, req, body, clientAbort.signal);

      if (response.aborted || clientAbort.signal.aborted) {
        await response.response?.body?.cancel();
        return;
      }

      if (response.ok) {
        await streamResponse(res, response.response!, clientAbort.signal, this.config.requestTimeoutMs);
        if (this.config.overrideAuth && res.writableFinished && !clientAbort.signal.aborted) {
          this.pool.markSuccess(selected);
        }
        return;
      }

      if (!this.config.overrideAuth) {
        // A client-supplied authorization failure does not belong to any local account.
        writeErrorResponse(res, response);
        return;
      }

      if (response.quota) {
        excluded.add(selected.name);
        this.pool.markQuota(selected, this.config.cooldownSeconds, response.resetAtMs);
        this.pool.clearAssignment(sessionKey);
        if (response.retryAfter !== undefined || response.status >= 500) {
          writeErrorResponse(res, response);
          return;
        }
        process.stdout.write(`Gateway: quota hit, switching from ${selected.name}\n`);
        continue;
      }

      if (response.authFailure) {
        excluded.add(selected.name);
        this.pool.markAuthFailure(selected, "auth_failed");
        this.pool.clearAssignment(sessionKey);
        process.stdout.write(`Gateway: auth failure on ${selected.name}\n`);
        continue;
      }

      process.stdout.write(
        `Gateway: upstream error ${response.status} on ${selected.name}\n`
      );

      writeErrorResponse(res, response);
      return;
    }

    res.writeHead(500).end("gateway_exhausted");
  }

  private async selectAccount(sessionKey: string, excluded: Set<string>): Promise<AccountState | undefined> {
    if (this.config.balanced) {
      await this.pool.ensureUsage({
        codex: this.config.codex,
        timeoutMs: this.config.usageTimeoutMs
      }, this.config.usageRefreshMs);
    }

    const sticky = this.config.balanced ? undefined : this.pool.getStickyAccount(sessionKey);

    if (sticky && !excluded.has(sticky.name) && sticky.cooldownUntilMs <= Date.now()) {
      return sticky;
    }

    const picked = this.config.balanced
      ? this.pool.pickBalancedAvailable(excluded)
      : this.pool.pickNextAvailable(excluded);

    if (picked) {
      this.pool.assignAccount(sessionKey, picked.name);
    }

    return picked;
  }

  private async forwardRequest(
    account: AccountState,
    req: IncomingMessage,
    body: Buffer,
    abortSignal: AbortSignal
  ): Promise<ForwardResult> {
    const targetUrl = buildTargetUrl(this.config.baseUrl, req.url ?? "");

    if (shouldForceQuota(account.name)) {
      return {
        ok: false,
        status: 429,
        authFailure: false,
        quota: true,
        bodyText: "forced_quota"
      };
    }
    const accessToken = this.config.overrideAuth ? await this.ensureAccessToken(account) : undefined;

    if (this.config.overrideAuth && !accessToken) {
      return {
        ok: false,
        status: 401,
        authFailure: true,
        quota: false,
        bodyText: "missing_access_token"
      };
    }

    const headers = buildForwardHeaders(req, account, accessToken, this.config);
    return this.fetchWithRetry(targetUrl, req.method, headers, body, abortSignal);
  }

  private async fetchOnce(
    targetUrl: URL,
    method: string | undefined,
    headers: Headers,
    body: Buffer,
    externalSignal?: AbortSignal
  ): Promise<ForwardResult> {
    if (process.env.CAO_DEBUG_HEADERS === "1") {
      const names: string[] = [];
      headers.forEach((_value, name) => names.push(name));
      process.stdout.write("Gateway: upstream header names: " + names.join(", ") + "\n");
    }

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onAbort, { once: true });
      }
    }
    const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);

    try {
      const response = await fetch(targetUrl, {
        method,
        headers,
        body: body.length > 0 ? body : undefined,
        signal: controller.signal,
        redirect: "manual"
      });

      if (response.status >= 300 && response.status < 400 && response.status !== 304) {
        await response.body?.cancel();
        return {
          ok: false, status: 502, authFailure: false, quota: false,
          retryable: false, bodyText: "upstream_redirect"
        };
      }

      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        return {
          ok: false,
          status: response.status,
          authFailure: true,
          quota: false,
          retryable: false,
          bodyText: "upstream_auth_failed"
        };
      }

      if (response.ok || response.status === 304) {
        return { ok: true, status: response.status, response, quota: false, authFailure: false };
      }

      const retryAfter = connectionHeaders(response.headers.get("connection")).has("retry-after")
        ? undefined
        : response.headers.get("retry-after") ?? undefined;
      const errorBody = await tryReadErrorBody(response);
      if (errorBody.quota) {
        return {
          ok: false,
          status: response.status,
          authFailure: false,
          quota: true,
          retryable: false,
          resetAtMs: errorBody.resetAtMs,
          retryAfter,
          bodyText: errorBody.rawText
        };
      }

      return {
        ok: false,
        status: response.status,
        authFailure: false,
        quota: false,
        retryable: retryAfter === undefined && isRetryableStatus(response.status),
        retryAfter,
        bodyText: errorBody.rawText
      };
    } catch {
      if (controller.signal.aborted) {
        if (externalSignal?.aborted) {
          return {
            ok: false,
            status: 499,
            authFailure: false,
            quota: false,
            aborted: true,
            retryable: false,
            bodyText: "client_aborted"
          };
        }
        return {
          ok: false,
          status: 504,
          authFailure: false,
          quota: false,
          retryable: true,
          bodyText: "gateway_timeout"
        };
      }
      return {
        ok: false,
        status: 502,
        authFailure: false,
        quota: false,
        retryable: true,
        bodyText: "gateway_fetch_error"
      };
    } finally {
      clearTimeout(timeout);
      externalSignal?.removeEventListener("abort", onAbort);
    }
  }

  private async fetchWithRetry(
    targetUrl: URL,
    method: string | undefined,
    headers: Headers,
    body: Buffer,
    externalSignal?: AbortSignal
  ): Promise<ForwardResult> {
    // A failed response does not tell us whether a write already took effect.
    const safe = method === "GET" || method === "HEAD" || method === "OPTIONS";
    const maxRetries = safe ? normalizeRetryCount(this.config.upstreamMaxRetries) : 0;
    const baseDelayMs = Math.max(0, this.config.upstreamRetryBaseMs);
    const maxDelayMs = Math.max(baseDelayMs, this.config.upstreamRetryMaxMs);
    const jitterMs = Math.max(0, this.config.upstreamRetryJitterMs);
    const maxAttempts = maxRetries + 1;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (externalSignal?.aborted) {
        return {
          ok: false,
          status: 499,
          authFailure: false,
          quota: false,
          aborted: true,
          retryable: false,
          bodyText: "client_aborted"
        };
      }

      const result = await this.fetchOnce(targetUrl, method, headers, body, externalSignal);

      if (result.ok || result.quota || result.authFailure || result.aborted) {
        return result;
      }

      if (!result.retryable || attempt >= maxAttempts - 1) {
        return result;
      }

      const delayMs = computeRetryDelay(attempt, baseDelayMs, maxDelayMs, jitterMs);
      const shouldContinue = await sleepWithAbort(delayMs, externalSignal);
      if (!shouldContinue) {
        return {
          ok: false,
          status: 499,
          authFailure: false,
          quota: false,
          aborted: true,
          retryable: false,
          bodyText: "client_aborted"
        };
      }
    }

    return {
      ok: false,
      status: 502,
      authFailure: false,
      quota: false,
      retryable: false,
      bodyText: "gateway_retry_exhausted"
    };
  }

  private async ensureAccessToken(account: AccountState): Promise<string | undefined> {
    if (this.pool.isTokenFresh(account, TOKEN_REFRESH_BUFFER_SECONDS)) {
      return account.tokens.accessToken;
    }

    const existing = this.inFlightRefresh.get(account.name);
    if (existing) {
      const updated = await existing;
      return updated.accessToken;
    }

    const refreshPromise = this.refreshToken(account);
    this.inFlightRefresh.set(account.name, refreshPromise);

    try {
      const refreshed = await refreshPromise;
      return refreshed.accessToken;
    } finally {
      this.inFlightRefresh.delete(account.name);
    }
  }

  private async refreshToken(account: AccountState): Promise<TokenPair> {
    const response = await fetch("https://auth.openai.com/oauth/token", {
      method: "POST",
      signal: AbortSignal.timeout(this.config.requestTimeoutMs),
      redirect: "error",
      headers: {
        "content-type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: account.tokens.refreshToken,
        client_id: this.config.oauthClientId
      })
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("token_refresh_failed");
    }

    const payload = (await response.json()) as {
      access_token: string;
      refresh_token: string;
      id_token?: string;
      account_id?: string;
    };

    const details = deriveTokenDetails(payload.access_token, payload.id_token);

    const updated: TokenPair = {
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token,
      idToken: payload.id_token,
      accountId: payload.account_id ?? details.chatgptAccountId,
      ...details
    };

    this.pool.updateTokens(account, updated);

    return updated;
  }
}

interface ForwardResult {
  ok: boolean;
  status: number;
  response?: Response;
  quota: boolean;
  resetAtMs?: number;
  authFailure: boolean;
  aborted?: boolean;
  retryable?: boolean;
  retryAfter?: string;
  bodyText?: string;
}

function resolveSessionKey(req: IncomingMessage): string {
  const headerKeys = ["x-session-id", "openai-session", "x-openai-session", "x-request-id"];

  for (const key of headerKeys) {
    const value = req.headers[key] as string | undefined;
    if (value) {
      return `${key}:${value}`;
    }
  }

  return req.socket.remoteAddress ? `ip:${req.socket.remoteAddress}` : "default";
}

function buildForwardHeaders(
  req: IncomingMessage,
  account: AccountState,
  accessToken: string | undefined,
  config: GatewayConfig
): Headers {
  const headers = new Headers();
  const skip = connectionHeaders(req.headers.connection);

  for (const [key, value] of Object.entries(req.headers)) {
    if (!value) {
      continue;
    }

    const lowerKey = key.toLowerCase();

    if (lowerKey === "host" || skip.has(lowerKey)) {
      continue;
    }

    if (lowerKey === "content-length") {
      continue;
    }

    if (config.overrideAuth && lowerKey === "authorization") {
      continue;
    }

    if (config.overrideAuth && lowerKey === "cookie") {
      continue;
    }

    if (Array.isArray(value)) {
      headers.set(key, value.join(","));
    } else {
      headers.set(key, value);
    }
  }

  headers.set("accept-encoding", "identity");
  if (config.overrideAuth && accessToken) {
    headers.set("authorization", `Bearer ${accessToken}`);
  }

  if (config.overrideAuth) {
    applyAccountHeaders(headers, account);
  }

  return headers;
}

function applyAccountHeaders(headers: Headers, account: AccountState): void {
  const sessionId = account.tokens.sessionId;
  if (sessionId) {
    headers.set("openai-session", sessionId);
    headers.set("x-openai-session", sessionId);
  }

  const accountId = account.tokens.chatgptAccountId ?? account.tokens.accountId;
  if (accountId) {
    headers.set("openai-account-id", accountId);
    headers.set("x-openai-account-id", accountId);
  }

  const userId = account.tokens.userId ?? account.tokens.chatgptUserId;
  if (userId) {
    headers.set("openai-user-id", userId);
    headers.set("x-openai-user-id", userId);
  }

  const organizationId = account.tokens.organizationId;
  if (organizationId) {
    headers.set("openai-organization", organizationId);
    headers.set("openai-organization-id", organizationId);
  }
}

function shouldForceQuota(accountName: string): boolean {
  const forced = process.env.CAO_FORCE_QUOTA_ACCOUNTS;
  if (!forced) {
    return false;
  }

  return forced
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
    .includes(accountName);
}

function writeErrorResponse(res: ServerResponse, { status, bodyText, retryAfter }: ForwardResult): void {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    return;
  }
  if (retryAfter !== undefined) res.setHeader("retry-after", retryAfter);
  res.writeHead(status, { "content-type": "application/json" });
  if (!bodyText) {
    res.end("{}");
    return;
  }
  try {
    JSON.parse(bodyText);
    res.end(bodyText);
  } catch {
    res.end(JSON.stringify({ error: bodyText }));
  }
}

function buildTargetUrl(baseUrl: string, requestPath: string): URL {
  const base = new URL(baseUrl);
  const requestUrl = new URL(requestPath, "http://localhost");
  const basePath = base.pathname.endsWith("/") ? base.pathname.slice(0, -1) : base.pathname;
  const requestPathname = requestUrl.pathname.startsWith("/")
    ? requestUrl.pathname
    : `/${requestUrl.pathname}`;

  base.pathname = `${basePath}${requestPathname}`;
  base.search = requestUrl.search;

  if (baseUrl.includes("chatgpt.com/backend-api/codex")) {
    if (base.pathname.startsWith("/backend-api/codex/v1/responses")) {
      base.pathname = "/backend-api/codex/responses/compact";
      base.search = "";
    }
  }

  return base;
}

async function tryReadErrorBody(
  response: Response
): Promise<{ quota: boolean; resetAtMs?: number; rawText: string }> {
  const rawText = await readErrorText(response);

  try {
    const parsed = JSON.parse(rawText) as {
      error?: { type?: string; resets_at?: number; resets_in_seconds?: number };
    };

    if (parsed.error?.type === "usage_limit_reached") {
      const resetAtMs = parsed.error.resets_at ? parsed.error.resets_at * 1000 : undefined;
      return { quota: true, resetAtMs, rawText };
    }

    if (response.status === 429) {
      const resetAtMs = parsed.error?.resets_at ? parsed.error.resets_at * 1000 : undefined;
      return { quota: true, resetAtMs, rawText };
    }
  } catch {
    if (response.status === 429) {
      return { quota: true, rawText };
    }
  }

  return { quota: false, rawText };
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 && status < 600;
}

function normalizeRetryCount(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.floor(value));
}

function computeRetryDelay(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  jitterMs: number
): number {
  if (baseDelayMs <= 0) {
    return 0;
  }

  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  const jitter = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
  return Math.min(maxDelayMs, exponential + jitter);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) {
    return Promise.resolve(true);
  }

  if (signal?.aborted) {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup(true);
    }, ms);

    const onAbort = () => cleanup(false);

    const cleanup = (result: boolean) => {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve(result);
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}
