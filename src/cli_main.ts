#!/usr/bin/env node

import { Command } from "commander";
import { registerStatusCommands } from "./status_command";
import { formatTimestampWithRelative } from "./status_output";
import fs from "fs";
import os from "os";
import path from "path";
import { createInterface } from "readline/promises";
import { isAccountFile } from "./account_file";
import { writeJsonFile } from "./local_files";
import {
  addAccount,
  ensureAccountConfig,
  ensureAccountDir,
  ensureBaseDir,
  getAccountOrder,
  removeAccount,
  setDefaultAccount,
  validateAccountName
} from "./account_manager";
import { inspectAccounts, type AccountInspection } from "./account_inspector";
import { updateAccountStatus } from "./account_status_store";
import { isCodexLoggedIn, runCodexLogin } from "./codex_auth";
import { AUTH_FILE_NAME } from "./constants";
import { disableGatewayConfig, enableGatewayConfig, getCodexConfigPath } from "./gateway/codex_config";
import { AccountPool } from "./gateway/account_pool";
import { loadGatewayConfig, resolveGatewayConfig, saveGatewayConfig } from "./gateway/gateway_config";
import { startGatewayServer } from "./gateway/server";
import { disableGatewayShim, enableGatewayShim } from "./gateway/codex_shim";
import type { GatewayConfig } from "./gateway/gateway_config";
import { applyLaunchctlEnv } from "./gateway/launchctl_env";
import { getAccountDir, getBaseDir } from "./paths";
import { loadRegistry } from "./registry_store";
import { runCodexOnce } from "./process_runner";

interface AddOptions {
  codex: string;
  login: boolean;
  deviceAuth: boolean;
}

interface ImportCodexAuthOptions {
  source: string;
  overwrite: boolean;
  current?: string;
  default?: string;
}

interface RunOptions {
  account?: string;
  codex: string;
  fallback: boolean;
  gateway: boolean;
  gatewayUrl: string;
  maxPasses: string;
  retryDelay: string;
}

interface GatewayStartOptions {
  bind: string;
  port: string;
  baseUrl: string;
  cooldownSeconds: string;
  maxRetryPasses: string;
  timeoutMs: string;
  upstreamRetries: string;
  upstreamRetryBaseMs: string;
  upstreamRetryMaxMs: string;
  upstreamRetryJitterMs: string;
  save: boolean;
  passthroughAuth?: boolean;
  appEnv: boolean;
}

const program = new Command();

program
  .name("codex-account-orchestrator")
  .version(require("../package.json").version)
  .description("Codex OAuth account fallback orchestrator")
  .option("--data-dir <path>", "Custom data directory");

program
  .command("add")
  .argument("<name>", "Account name")
  .description("Register a new account and create its config")
  .option("--codex <path>", "Path to the codex binary", "codex")
  .option("--no-login", "Skip OAuth login")
  .option("--device-auth", "Use device auth flow")
  .action(async (name: string, options: AddOptions) => {
    const baseDir = getBaseDir(program.opts().dataDir);
    const registry = addAccount(baseDir, name);
    const normalizedName = validateAccountName(name);
    const accountDir = getAccountDir(baseDir, normalizedName);

    process.stdout.write(`Added account: ${normalizedName}\n`);
    process.stdout.write(`Account directory: ${accountDir}\n`);
    process.stdout.write(`Default account: ${registry.default_account ?? "(none)"}\n`);
    process.stdout.write("Run `cao run` to start with fallback.\n");

    if (!options.login) {
      return;
    }

    const alreadyLoggedIn = await isCodexLoggedIn(options.codex, accountDir);

    if (alreadyLoggedIn) {
      process.stdout.write("OAuth already configured for this account.\n");
      return;
    }

    process.stdout.write("Starting OAuth login...\n");
    const exitCode = await runCodexLogin(options.codex, accountDir, options.deviceAuth);

    if (exitCode !== 0) {
      process.stderr.write("OAuth login failed.\n");
      process.exit(exitCode);
    }

    const authPath = getAuthFilePath(accountDir);
    if (!fs.existsSync(authPath)) {
      process.stderr.write(
        "Warning: OAuth login completed but auth.json was not found. Check your Codex auth store.\n"
      );
    }
  });

program
  .command("list")
  .description("List registered accounts")
  .action(() => {
    const baseDir = getBaseDir(program.opts().dataDir);
    ensureBaseDir(baseDir);
    const inspections = inspectAccounts(baseDir);

    if (inspections.length === 0) {
      process.stdout.write("No accounts registered. Use `cao add <name>` first.\n");
      return;
    }

    renderAccountSummary(inspections);
  });

program
  .command("switch")
  .argument("[name]", "Account name")
  .description("Switch the default account (interactive if omitted)")
  .action(async (name?: string) => {
    const baseDir = getBaseDir(program.opts().dataDir);
    ensureBaseDir(baseDir);

    const inspections = inspectAccounts(baseDir);
    if (inspections.length === 0) {
      throw new Error("No accounts registered. Use `cao add <name>` first.");
    }

    const resolved = name ?? (await promptForAccountSelection(inspections));

    if (!resolved) {
      process.stdout.write("No account selected.\n");
      return;
    }

    const registry = setDefaultAccount(baseDir, resolved);
    process.stdout.write(`Default account set to: ${registry.default_account}\n`);
  });

program
  .command("current")
  .description("Show the current default account")
  .action(() => {
    const baseDir = getBaseDir(program.opts().dataDir);
    ensureBaseDir(baseDir);
    const registry = loadRegistry(baseDir);

    if (!registry.default_account) {
      process.stdout.write("No default account set.\n");
      return;
    }

    process.stdout.write(`${registry.default_account}\n`);
  });

registerStatusCommands(program);

const importCommand = program.command("import").description("Import accounts from other tools");

importCommand
  .command("codex-auth")
  .description("Import account snapshots from codex-auth")
  .option(
    "--source <path>",
    "Source directory with codex-auth snapshots",
    path.join(os.homedir(), ".codex", "accounts")
  )
  .option("--overwrite", "Overwrite existing auth.json files")
  .option("--current <name>", "Treat this account as active during import")
  .option("--default <name>", "Set this account as the default after import")
  .action((options: ImportCodexAuthOptions) => {
    const baseDir = getBaseDir(program.opts().dataDir);
    ensureBaseDir(baseDir);

    const sourceDir = path.resolve(options.source);

    if (!fs.existsSync(sourceDir)) {
      process.stderr.write(`Source directory not found: ${sourceDir}\n`);
      process.exit(1);
      return;
    }

    const snapshotFiles = fs.readdirSync(sourceDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort();

    if (snapshotFiles.length === 0) {
      process.stdout.write(`No snapshot files found in ${sourceDir}.\n`);
      return;
    }

    const importedNames: string[] = [];
    let skippedCount = 0;
    let errorCount = 0;

    for (const fileName of snapshotFiles) {
      const rawName = path.basename(fileName, ".json");
      let normalizedName: string;

      try {
        normalizedName = validateAccountName(rawName);
      } catch (error) {
        process.stderr.write(
          `Skipping snapshot '${fileName}': ${(error as Error).message}\n`
        );
        errorCount += 1;
        continue;
      }

      const sourcePath = path.join(sourceDir, fileName);
      let parsed: unknown;

      try {
        parsed = JSON.parse(fs.readFileSync(sourcePath, "utf8")) as unknown;
      } catch {
        process.stderr.write(`Skipping snapshot '${fileName}': unreadable or invalid JSON.\n`);
        errorCount += 1;
        continue;
      }

      if (!isAccountFile(parsed)) {
        process.stderr.write(`Skipping snapshot '${fileName}': invalid account data.\n`);
        errorCount += 1;
        continue;
      }

      const accountDir = getAccountDir(baseDir, normalizedName);
      const authPath = getAuthFilePath(accountDir);

      if (fs.existsSync(authPath) && !options.overwrite) {
        skippedCount += 1;
        continue;
      }

      writeJsonFile(authPath, parsed);
      addAccount(baseDir, normalizedName);
      importedNames.push(normalizedName);
    }

    const activeName =
      options.default ??
      options.current ??
      findCodexAuthActiveAccount(sourceDir) ??
      undefined;

    if (activeName) {
      try {
        const normalizedActive = validateAccountName(activeName);
        const registry = loadRegistry(baseDir);

        if (registry.accounts.includes(normalizedActive)) {
          setDefaultAccount(baseDir, normalizedActive);
          process.stdout.write(`Default account set to: ${normalizedActive}\n`);
        } else {
          errorCount += 1;
          process.stderr.write(
            `Requested default '${normalizedActive}' not found in imported accounts.\n`
          );
        }
      } catch (error) {
        errorCount += 1;
        process.stderr.write(
          `Unable to set default account: ${(error as Error).message}\n`
        );
      }
    }

    process.stdout.write(
      `Import complete. Imported: ${importedNames.length}, skipped: ${skippedCount}, errors: ${errorCount}.\n`
    );

    if (errorCount > 0) {
      process.exitCode = 1;
    }
    if (importedNames.length > 0) {
      process.stdout.write(`Imported accounts: ${importedNames.join(", ")}\n`);
    }
  });

program
  .command("use")
  .argument("<name>", "Account name")
  .description("Set the default account")
  .action((name: string) => {
    const baseDir = getBaseDir(program.opts().dataDir);
    const registry = setDefaultAccount(baseDir, name);
    process.stdout.write(`Default account set to: ${registry.default_account}\n`);
  });

program
  .command("remove")
  .argument("<name>", "Account name")
  .option("--keep-files", "Keep account files on disk")
  .description("Remove an account from fallback rotation")
  .action((name: string, options: { keepFiles: boolean }) => {
    const baseDir = getBaseDir(program.opts().dataDir);
    const registry = removeAccount(baseDir, name, !options.keepFiles);
    process.stdout.write(`Removed account: ${name}\n`);
    process.stdout.write(`Default account: ${registry.default_account ?? "(none)"}\n`);
  });

const gateway = program.command("gateway").description("Manage CAO gateway");

gateway
  .command("start")
  .description("Start the local gateway for seamless account switching")
  .option("--bind <address>", "Bind address", "127.0.0.1")
  .option("--port <port>", "Port", "4319")
  .option("--base-url <url>", "Upstream OpenAI base URL", "https://chatgpt.com/backend-api/codex")
  .option("--cooldown-seconds <seconds>", "Cooldown for quota-hit accounts", "900")
  .option("--max-retry-passes <count>", "Max retry passes per request", "1")
  .option("--timeout-ms <ms>", "Request timeout in milliseconds", "120000")
  .option("--upstream-retries <count>", "Retries for upstream 5xx/network errors", "2")
  .option("--upstream-retry-base-ms <ms>", "Base delay for upstream retries", "200")
  .option("--upstream-retry-max-ms <ms>", "Max delay for upstream retries", "2000")
  .option("--upstream-retry-jitter-ms <ms>", "Jitter for upstream retries", "120")
  .option("--passthrough-auth", "Do not override Authorization header")
  .option(
    "--no-app-env",
    "Do not export OPENAI_BASE_URL via launchctl for GUI apps (macOS only)"
  )
  .option("--save", "Persist options to gateway.json")
  .action((options: GatewayStartOptions) => {
    const baseDir = getBaseDir(program.opts().dataDir);
    ensureBaseDir(baseDir);

    const overrides = buildGatewayOverrides(options);
    const merged = resolveGatewayConfig({
      ...loadGatewayConfig(),
      ...overrides
    });

    if (options.save) {
      saveGatewayConfig({
        bindAddress: merged.bindAddress,
        port: merged.port,
        baseUrl: merged.baseUrl,
        cooldownSeconds: merged.cooldownSeconds,
        maxRetryPasses: merged.maxRetryPasses,
        requestTimeoutMs: merged.requestTimeoutMs,
        upstreamMaxRetries: merged.upstreamMaxRetries,
        upstreamRetryBaseMs: merged.upstreamRetryBaseMs,
        upstreamRetryMaxMs: merged.upstreamRetryMaxMs,
        upstreamRetryJitterMs: merged.upstreamRetryJitterMs,
        overrideAuth: merged.overrideAuth
      });
    }

    const pool = AccountPool.loadFromRegistry(baseDir);

    if (pool.getAccounts().length === 0) {
      process.stderr.write("No accounts with auth.json were found. Run `cao add` first.\n");
      process.exit(1);
      return;
    }

    const gatewayClientBaseUrl = formatGatewayClientBaseUrl(merged);
    const shouldExportAppEnv = options.appEnv && process.platform === "darwin";
    const appEnv = shouldExportAppEnv
      ? applyLaunchctlEnv("OPENAI_BASE_URL", gatewayClientBaseUrl)
      : undefined;

    const server = startGatewayServer(pool, merged);

    process.stdout.write(
      `Gateway started on http://${merged.bindAddress}:${merged.port} (upstream ${merged.baseUrl})\n`
    );
    if (appEnv && !appEnv.applied) {
      process.stderr.write(
        `Warning: failed to export OPENAI_BASE_URL via launchctl (${appEnv.error ?? "unknown"}).\n`
      );
    }
    if (appEnv?.applied) {
      process.stdout.write(
        `Exported OPENAI_BASE_URL for GUI apps via launchctl: ${gatewayClientBaseUrl}\n`
      );
      process.stdout.write(
        "Note: Codex Desktop must be fully quit (Cmd+Q) and relaunched to pick up new env.\n"
      );
    }

    let cleanedUp = false;
    const cleanup = (exitCode: number): void => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;

      if (appEnv) {
        appEnv.restore();
      }

      server.close(() => {
        process.stdout.write("Gateway stopped.\n");
        process.exit(exitCode);
      });
    };

    process.on("SIGINT", () => cleanup(0));
    process.on("SIGTERM", () => cleanup(0));
  });

gateway
  .command("status")
  .description("Show gateway config and account readiness")
  .action(() => {
    const baseDir = getBaseDir(program.opts().dataDir);
    ensureBaseDir(baseDir);
    const config = resolveGatewayConfig(loadGatewayConfig());
    const pool = AccountPool.loadFromRegistry(baseDir);
    const inspections = inspectAccounts(baseDir);
    const inspectionsByName = new Map(inspections.map((inspection) => [inspection.name, inspection]));
    const nowMs = Date.now();

    process.stdout.write(`Bind: ${config.bindAddress}:${config.port}\n`);
    process.stdout.write(`Upstream: ${config.baseUrl}\n`);
    process.stdout.write(`Override auth: ${config.overrideAuth ? "yes" : "no"}\n`);
    process.stdout.write(`Accounts: ${pool.getAccounts().length}\n`);

    for (const account of pool.getAccounts()) {
      const inspection = inspectionsByName.get(account.name);
      const cooldown =
        account.cooldownUntilMs > nowMs
          ? `cooldown ${Math.ceil((account.cooldownUntilMs - nowMs) / 1000)}s`
          : "ready";
      const tokenExpiry = formatTimestampWithRelative(inspection?.tokenDetails?.expiresAtMs, nowMs);
      const lastRefresh = formatTimestampWithRelative(inspection?.lastRefreshAtMs, nowMs);
      process.stdout.write(
        `- ${account.name} (${cooldown}) | token_expires_at: ${tokenExpiry} | last_refresh_at: ${lastRefresh}\n`
      );
    }
  });

gateway
  .command("enable")
  .description("Install a codex shim that routes traffic through the gateway")
  .option("--base-url <url>", "Gateway base URL", "http://127.0.0.1:4319")
  .action((options: { baseUrl: string }) => {
    disableGatewayConfig();
    enableGatewayConfig({ baseUrl: options.baseUrl });
    const result = enableGatewayShim(options.baseUrl);
    process.stdout.write(`Codex config updated: ${getCodexConfigPath()}\n`);
    process.stdout.write(`Codex shim installed: ${result.shimPath}\n`);
    process.stdout.write(`Real codex: ${result.realCodexPath}\n`);
    if (!result.inPath) {
      process.stdout.write(
        `Warning: ${path.dirname(result.shimPath)} is not in PATH. Update PATH to use the shim.\n`
      );
    }
  });

gateway
  .command("disable")
  .description("Remove the codex shim and restore config backup if present")
  .action(() => {
    const removed = disableGatewayShim();
    disableGatewayConfig();
    process.stdout.write(`Codex config restored: ${getCodexConfigPath()}\n`);
    process.stdout.write(removed ? "Codex shim removed.\n" : "No codex shim found.\n");
  });

program
  .command("run")
  .option("--account <name>", "Run with a specific account")
  .option("--codex <path>", "Path to the codex binary", "codex")
  .option("--gateway", "Route Codex traffic through the local gateway")
  .option("--gateway-url <url>", "Gateway base URL", "http://127.0.0.1:4319")
  .option("--no-fallback", "Disable automatic fallback")
  .option("--max-passes <count>", "Retry passes when all accounts hit quota", "2")
  .option("--retry-delay <seconds>", "Delay between retry passes in seconds", "0")
  .description("Run codex with OAuth fallback across accounts")
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (options: RunOptions) => {
    const baseDir = getBaseDir(program.opts().dataDir);
    ensureBaseDir(baseDir);

    const registry = loadRegistry(baseDir);
    const orderedAccounts = getAccountOrder(registry);
    const codexArgs = normalizeCodexArgs(getCodexArgs(process.argv), options.codex);

    if (orderedAccounts.length === 0) {
      process.stderr.write("No accounts registered. Use `cao add <name>` first.\n");
      process.exit(1);
      return;
    }

    const resolvedAccounts = resolveAccounts(orderedAccounts, options.account);

    if (resolvedAccounts.length === 0) {
      process.stderr.write("No matching accounts found.\n");
      process.exit(1);
      return;
    }

    await runWithFallback(options, baseDir, resolvedAccounts, codexArgs);
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unexpected failure.";
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode = 1;
});

function resolveAccounts(ordered: string[], requested?: string): string[] {
  if (!requested) {
    return ordered;
  }

  const normalized = validateAccountName(requested);

  if (ordered.includes(normalized)) {
    return [normalized];
  }

  return [];
}

function getCodexArgs(argv: string[]): string[] {
  const separatorIndex = argv.indexOf("--");

  if (separatorIndex === -1) {
    return [];
  }

  return argv.slice(separatorIndex + 1);
}

function normalizeCodexArgs(args: string[], codexBin: string): string[] {
  if (args.length === 0) {
    return args;
  }

  if (codexBin === "codex" && args[0] === "codex") {
    return args.slice(1);
  }

  return args;
}

function getAuthFilePath(accountDir: string): string {
  return path.join(accountDir, AUTH_FILE_NAME);
}

async function promptForAccountSelection(
  inspections: AccountInspection[]
): Promise<string | undefined> {
  if (!process.stdin.isTTY) {
    throw new Error("No TTY available. Please provide an account name.");
  }

  process.stdout.write("Select an account:\n");
  for (let index = 0; index < inspections.length; index += 1) {
    const inspection = inspections[index];
    const marker = inspection.isDefault ? "*" : " ";
    process.stdout.write(`${index + 1}. ${marker} ${inspection.name}\n`);
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question("Enter a number or name (blank to cancel): ")).trim();
  rl.close();

  if (!answer) {
    return undefined;
  }

  if (/^\d+$/.test(answer)) {
    const selected = inspections[Number(answer) - 1];
    if (!selected) {
      throw new Error("Selection is outside the account list.");
    }
    return selected.name;
  }

  return validateAccountName(answer);
}

function findCodexAuthActiveAccount(sourceDir: string): string | undefined {
  const parentDir = path.dirname(sourceDir);
  const candidates = [
    path.join(sourceDir, ".active"),
    path.join(sourceDir, "active"),
    path.join(sourceDir, ".current"),
    path.join(sourceDir, "current"),
    path.join(sourceDir, ".selected"),
    path.join(sourceDir, "selected"),
    path.join(parentDir, ".active"),
    path.join(parentDir, "active"),
    path.join(parentDir, ".current"),
    path.join(parentDir, "current"),
    path.join(parentDir, ".selected"),
    path.join(parentDir, "selected")
  ];

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }

    try {
      const value = fs.readFileSync(candidate, "utf8").trim();
      if (value.length > 0) {
        return value;
      }
    } catch {
      continue;
    }
  }

  return undefined;
}

function renderAccountSummary(inspections: AccountInspection[]): void {
  for (const inspection of inspections) {
    const marker = inspection.isDefault ? "*" : " ";
    const status = inspection.loggedIn ? "logged-in" : "not-logged-in";
    process.stdout.write(`${marker} ${inspection.name} (${status})\n`);
  }
}

function buildGatewayOverrides(options: GatewayStartOptions): Partial<GatewayConfig> {
  const overrides: Partial<GatewayConfig> = {};

  overrides.bindAddress = options.bind;
  overrides.baseUrl = options.baseUrl;
  overrides.overrideAuth = !options.passthroughAuth;

  const port = Number.parseInt(options.port, 10);
  if (!Number.isNaN(port)) {
    overrides.port = port;
  }

  const cooldown = Number.parseInt(options.cooldownSeconds, 10);
  if (!Number.isNaN(cooldown)) {
    overrides.cooldownSeconds = cooldown;
  }

  const maxRetries = Number.parseInt(options.maxRetryPasses, 10);
  if (!Number.isNaN(maxRetries)) {
    overrides.maxRetryPasses = maxRetries;
  }

  const timeout = Number.parseInt(options.timeoutMs, 10);
  if (!Number.isNaN(timeout)) {
    overrides.requestTimeoutMs = timeout;
  }

  const upstreamRetries = Number.parseInt(options.upstreamRetries, 10);
  if (!Number.isNaN(upstreamRetries)) {
    overrides.upstreamMaxRetries = upstreamRetries;
  }

  const upstreamRetryBaseMs = Number.parseInt(options.upstreamRetryBaseMs, 10);
  if (!Number.isNaN(upstreamRetryBaseMs)) {
    overrides.upstreamRetryBaseMs = upstreamRetryBaseMs;
  }

  const upstreamRetryMaxMs = Number.parseInt(options.upstreamRetryMaxMs, 10);
  if (!Number.isNaN(upstreamRetryMaxMs)) {
    overrides.upstreamRetryMaxMs = upstreamRetryMaxMs;
  }

  const upstreamRetryJitterMs = Number.parseInt(options.upstreamRetryJitterMs, 10);
  if (!Number.isNaN(upstreamRetryJitterMs)) {
    overrides.upstreamRetryJitterMs = upstreamRetryJitterMs;
  }

  return overrides;
}

function formatGatewayClientBaseUrl(config: GatewayConfig): string {
  const rawHost = config.bindAddress.trim();
  const host =
    rawHost === "0.0.0.0"
      ? "127.0.0.1"
      : rawHost === "::"
        ? "::1"
        : rawHost;

  const hostPart = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${hostPart}:${config.port}`;
}

async function runWithFallback(
  options: RunOptions,
  baseDir: string,
  accounts: string[],
  codexArgs: string[]
): Promise<void> {
  const codexBin = options.codex;
  const gatewayUrl = options.gateway ? options.gatewayUrl : undefined;
  const fallbackEnabled = options.fallback && !options.gateway;
  const maxPasses = normalizeMaxPasses(options.maxPasses);
  const retryDelayMs = normalizeDelay(options.retryDelay);

  if (options.gateway && gatewayUrl) {
    process.stderr.write(`Gateway routing enabled: ${gatewayUrl}\n`);
    if (options.fallback) {
      process.stderr.write("Gateway mode disables CLI fallback (handled by gateway).\n");
    }
  }

  for (let passIndex = 0; passIndex < maxPasses; passIndex += 1) {
    let quotaFailures = 0;
    let lastExitCode = 1;

    for (let index = 0; index < accounts.length; index += 1) {
      const name = accounts[index];
      const accountDir = ensureAccountDir(baseDir, name);
      ensureAccountConfig(accountDir);
      const attemptAtMs = Date.now();

      updateAccountStatus(baseDir, name, (previous) => ({
        ...previous,
        lastAttemptAtMs: attemptAtMs
      }));

      process.stderr.write(`Using account: ${name}\n`);

      const result = await runCodexOnce(
        codexBin,
        codexArgs,
        accountDir,
        fallbackEnabled,
        gatewayUrl ? { OPENAI_BASE_URL: gatewayUrl } : {}
      );
      lastExitCode = result.exitCode;

      if (result.exitCode === 0) {
        updateAccountStatus(baseDir, name, (previous) => ({
          ...previous,
          lastAttemptAtMs: attemptAtMs,
          lastSuccessAtMs: Date.now(),
          consecutiveFailures: 0,
          cooldownUntilMs: undefined,
          lastError: undefined
        }));
        process.exit(0);
        return;
      }

      if (!fallbackEnabled) {
        updateAccountStatus(baseDir, name, (previous) => ({
          ...previous,
          lastAttemptAtMs: attemptAtMs,
          consecutiveFailures: (previous.consecutiveFailures ?? 0) + 1,
          cooldownUntilMs: undefined,
          lastError: `exit_code_${result.exitCode}`
        }));
        process.exit(result.exitCode);
        return;
      }

      if (!result.quotaError) {
        updateAccountStatus(baseDir, name, (previous) => ({
          ...previous,
          lastAttemptAtMs: attemptAtMs,
          consecutiveFailures: (previous.consecutiveFailures ?? 0) + 1,
          cooldownUntilMs: undefined,
          lastError: `exit_code_${result.exitCode}`
        }));
        process.exit(result.exitCode);
        return;
      }

      quotaFailures += 1;
      const quotaAtMs = Date.now();
      const cooldownUntilMs = retryDelayMs > 0 ? quotaAtMs + retryDelayMs : undefined;

      updateAccountStatus(baseDir, name, (previous) => ({
        ...previous,
        lastAttemptAtMs: attemptAtMs,
        lastQuotaAtMs: quotaAtMs,
        cooldownUntilMs,
        consecutiveFailures: (previous.consecutiveFailures ?? 0) + 1,
        lastError: "usage_limit_reached"
      }));
      const nextName = accounts[index + 1];

      if (nextName) {
        process.stderr.write(`Quota exhausted. Falling back to: ${nextName}\n`);
      }
    }

    if (!fallbackEnabled) {
      process.exit(lastExitCode);
      return;
    }

    if (quotaFailures === accounts.length) {
      if (passIndex < maxPasses - 1) {
        process.stderr.write("All accounts hit quota. Rechecking...\n");

        if (retryDelayMs > 0) {
          await delay(retryDelayMs);
        }

        continue;
      }

      process.stderr.write("All accounts exhausted due to quota.\n");
      process.exit(lastExitCode);
      return;
    }
  }
}

function normalizeMaxPasses(value: string): number {
  const parsed = Number.parseInt(value, 10);

  if (Number.isNaN(parsed) || parsed < 1) {
    return 1;
  }

  return parsed;
}

function normalizeDelay(value: string): number {
  const parsed = Number.parseFloat(value);

  if (Number.isNaN(parsed) || parsed <= 0) {
    return 0;
  }

  return Math.floor(parsed * 1000);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
