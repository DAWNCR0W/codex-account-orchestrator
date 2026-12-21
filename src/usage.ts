import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AUTH_FILE_NAME } from "./constants";
import { isRecord } from "./local_files";
import { getAccountDir, isAccountPathUsable } from "./paths";
import { resolveRealCodexPath } from "./gateway/codex_shim";

export interface UsageWindow {
  kind: "primary" | "secondary";
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export interface UsageSample {
  windows: UsageWindow[];
  observedAtMs: number;
}

export function usagePercent(sample: UsageSample | undefined): number | undefined {
  if (!sample || sample.windows.length === 0) return undefined;
  // Balance the most constrained window so a short window cannot hide weekly exhaustion.
  return Math.max(...sample.windows.map((window) => window.usedPercent));
}

export function remainingPercent(sample: UsageSample | undefined): number | undefined {
  const used = usagePercent(sample);
  return used === undefined ? undefined : 100 - used;
}

export function usageSpread(samples: Array<UsageSample | undefined>): number | undefined {
  const percentages = samples
    .map(usagePercent)
    .filter((percent): percent is number => percent !== undefined);
  if (percentages.length === 0) return undefined;
  return Math.max(...percentages) - Math.min(...percentages);
}

export type UsageResult =
  | { status: "ok"; windows: UsageWindow[] }
  | { status: "not-signed-in" | "unavailable" | "timeout" | "codex-unavailable" | "invalid-profile" };

export type UsageRow = UsageResult & { name: string; isDefault: boolean };

const unavailable = { status: "unavailable" } as const;
const MAX_OUTPUT = 1024 * 1024;

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

// Copy only the Codex windows. Other pools, account identifiers, credits and errors stay private.
export function parseUsage(result: unknown): UsageResult {
  if (!isRecord(result)) return unavailable;
  const byId = result.rateLimitsByLimitId;
  const limits = (isRecord(byId) && byId.codex) || result.rateLimits;
  if (!isRecord(limits) || (limits.limitId != null && limits.limitId !== "codex")) return unavailable;

  const windows: UsageWindow[] = [];
  for (const kind of ["primary", "secondary"] as const) {
    const item = limits[kind];
    if (item == null) continue;
    if (!isRecord(item)) return unavailable;
    const usedPercent = item.usedPercent;
    if (
      typeof usedPercent !== "number" ||
      !Number.isFinite(usedPercent) ||
      usedPercent < 0 ||
      usedPercent > 100
    ) {
      return unavailable;
    }
    const reset = positiveInteger(item.resetsAt);
    windows.push({
      kind,
      usedPercent,
      windowDurationMins: positiveInteger(item.windowDurationMins),
      resetsAt: reset && reset <= 253402300799 ? reset : null
    });
  }
  return windows.length ? { status: "ok", windows } : unavailable;
}

export interface UsageOptions {
  codex: string;
  timeoutMs: number;
}

export async function readUsage(baseDir: string, name: string, options: UsageOptions): Promise<UsageResult> {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) return { status: "invalid-profile" };
  const directory = getAccountDir(baseDir, name);
  try {
    if (!isAccountPathUsable(directory)) return { status: "invalid-profile" };
    const auth = fs.lstatSync(path.join(directory, AUTH_FILE_NAME), { throwIfNoEntry: false });
    if (!auth) return { status: "not-signed-in" };
    if (!auth.isFile()) return { status: "invalid-profile" };
    return await queryCodex(directory, options);
  } catch {
    return unavailable;
  }
}

function queryCodex(directory: string, { codex, timeoutMs }: UsageOptions): Promise<UsageResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: directory };
  for (const key of Object.keys(env)) {
    if (/^(OPENAI_|CHATGPT_|CODEX_(?!HOME$))/.test(key)) delete env[key];
  }
  const executable = resolveUsageExecutable(codex);
  const child = spawn(
    executable,
    ["-c", 'cli_auth_credentials_store="file"', "app-server", "--listen", "stdio://"],
    {
      env,
      cwd: directory,
      stdio: ["pipe", "pipe", "ignore"]
    }
  );

  return new Promise((resolve) => {
    let done = false;
    let initialized = false;
    let buffer = "";
    let bytes = 0;
    const timer = setTimeout(() => finish({ status: "timeout" }), timeoutMs);

    function finish(result: UsageResult): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        const force = setTimeout(() => child.kill("SIGKILL"), 500);
        force.unref();
        child.once("exit", () => clearTimeout(force));
      }
      resolve(result);
    }

    function interrupt(): void {
      process.exitCode = 130;
      finish(unavailable);
    }
    function terminate(): void {
      process.exitCode = 143;
      finish(unavailable);
    }

    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
    child.once("error", () => finish({ status: "codex-unavailable" }));
    child.once("close", () => finish(unavailable));
    child.stdin.on("error", () => finish(unavailable));
    child.stdout.on("error", () => finish(unavailable));

    function send(message: object): void {
      child.stdin.write(JSON.stringify(message) + "\n");
    }
    function receive(line: string): void {
      const message: unknown = JSON.parse(line);
      if (!isRecord(message) || message.method !== undefined || message.id !== (initialized ? 2 : 1)) return;
      if (message.error || !isRecord(message.result)) return finish(unavailable);
      if (initialized) return finish(parseUsage(message.result));
      initialized = true;
      send({ method: "initialized", params: {} });
      send({ id: 2, method: "account/rateLimits/read", params: {} });
    }

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (done) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_OUTPUT) return finish(unavailable);
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (done) break;
        if (!line.trim()) continue;
        try {
          receive(line);
        } catch {
          finish(unavailable);
        }
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "cao_usage", version: require("../package.json").version }
      }
    });
  });
}

function resolveUsageExecutable(codex: string): string {
  if (codex !== "codex") return /[\\/]/.test(codex) ? path.resolve(codex) : codex;
  return resolveRealCodexPath();
}
