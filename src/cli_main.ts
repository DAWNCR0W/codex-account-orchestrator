#!/usr/bin/env node

import { Command, InvalidArgumentError, Option } from "commander";
import { integerInRange } from "./cli_values";
import { registerStatusCommands } from "./status_command";
import { registerGatewayCommands } from "./gateway/commands";
import { gatewayClientUrl, loadGatewayConfig, resolveGatewayConfig, validateBaseUrl } from "./gateway/gateway_config";
import fs from "fs";
import os from "os";
import path from "path";
import { createInterface } from "readline/promises";
import { isAccountFile, readAccountFile } from "./account_file";
import { writeJsonFile } from "./local_files";
import {
  addAccount,
  ensureAccountConfig,
  ensureAccountDir,
  getAccountOrder,
  removeAccount,
  setDefaultAccount,
  validateAccountName
} from "./account_manager";
import { inspectAccounts, type AccountInspection } from "./account_inspector";
import { updateAccountStatus } from "./account_status_store";
import { isCodexLoggedIn, runCodexLogin } from "./codex_auth";
import { AUTH_FILE_NAME } from "./constants";
import { assertAccountPath, getAccountDir, getBaseDir } from "./paths";
import { loadRegistry } from "./registry_store";
import { readUsage, type UsageOptions, type UsageRow } from "./usage";
import { usageDashboard } from "./usage_output";
import { runCodexOnce } from "./process_runner";
import { registerServiceCommands } from "./service_commands";
import { registerClientCommands } from "./client_commands";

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
  gatewayUrl?: string;
  maxPasses: number;
  retryDelay: number;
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
  .addOption(new Option("--device-auth", "Use device auth flow").conflicts("login"))
  .action(async (name: string, options: AddOptions) => {
    const baseDir = getBaseDir(program.opts().dataDir);
    const registry = addAccount(baseDir, name);
    const normalizedName = validateAccountName(name);
    const accountDir = getAccountDir(baseDir, normalizedName);

    process.stdout.write(`Added account: ${normalizedName}\n`);
    process.stdout.write(`Account directory: ${accountDir}\n`);
    process.stdout.write(`Default account: ${registry.default_account ?? "(none)"}\n`);

    if (!options.login) {
      return;
    }

    const alreadyLoggedIn = await isCodexLoggedIn(options.codex, accountDir);

    if (!alreadyLoggedIn) {
      process.stdout.write("Starting OAuth login...\n");
      const exitCode = await runCodexLogin(options.codex, accountDir, options.deviceAuth);
      if (exitCode !== 0) {
        process.stderr.write("OAuth login failed.\n");
        process.exitCode = exitCode;
        return;
      }
    }

    if (!readAccountFile(accountDir)) {
      throw new Error("Codex reported success but auth.json is missing or invalid. Check the Codex auth store.");
    }
    process.stdout.write(alreadyLoggedIn ? "OAuth already configured for this account.\n" : "Login complete.\n");
  });

program
  .command("list")
  .description("List registered accounts")
  .action(() => {
    const baseDir = getBaseDir(program.opts().dataDir);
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
    const registry = loadRegistry(baseDir);

    if (!registry.default_account) {
      process.stdout.write("No default account set.\n");
      return;
    }

    process.stdout.write(`${registry.default_account}\n`);
  });

registerStatusCommands(program);

program
  .command("usage")
  .description("Compare live Codex usage windows and reset times")
  .option("--account <name>", "Query only this registered account")
  .option("--json", "Output a JSON array")
  .addOption(new Option("--select", "Prompt to choose the default account after comparison")
    .conflicts(["json", "account"]))
  .option("--codex <path>", "Path to the codex binary", "codex")
  .option("--timeout-ms <ms>", "Time limit per account", integerInRange(1, 120000), 15000)
  .action(async (options: UsageOptions & { account?: string; json?: boolean; select?: boolean }) => {
    if (options.select && !process.stdin.isTTY) throw new Error("Use --select in an interactive terminal.");
    const baseDir = getBaseDir(program.opts().dataDir);
    let damaged = false;
    const registry = loadRegistry(baseDir, () => { damaged = true; });
    const names = options.account === undefined ? registry.accounts : [validateAccountName(options.account)];
    const rows: UsageRow[] = [];
    for (const name of names) {
      if (!registry.accounts.includes(name)) throw new Error("Account not found: " + name);
      const usage = await readUsage(baseDir, name, options);
      if (process.exitCode === 130 || process.exitCode === 143) return;
      rows.push({ name, isDefault: name === registry.default_account, ...usage });
    }
    process.stdout.write(options.json ? JSON.stringify(rows, null, 2) + "\n" : usageDashboard(rows));
    if (damaged) {
      process.stderr.write("Invalid registry metadata. Check cao status --doctor before making changes.\n");
      process.exitCode = 2;
      return;
    }
    if (rows.some(row => row.status !== "ok")) process.exitCode = 2;
    if (options.select && rows.length) {
      const selected = await promptForAccountSelection(rows);
      if (!selected) return;
      if (!names.includes(selected)) throw new Error("Selection is outside the account list.");
      setDefaultAccount(baseDir, selected);
      process.stdout.write("Default account set to: " + selected + "\n");
    }
  });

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
    if (!options.source.trim()) throw new Error("Source directory cannot be empty.");
    const sourceDir = path.resolve(options.source);

    if (!fs.existsSync(sourceDir)) {
      process.stderr.write(`Source directory not found: ${sourceDir}\n`);
      process.exitCode = 1;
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
      assertAccountPath(accountDir);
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

registerGatewayCommands(program);
registerServiceCommands(program);
registerClientCommands(program);

program
  .command("run")
  .option("--account <name>", "Run with a specific account")
  .option("--codex <path>", "Path to the codex binary", "codex")
  .option("--gateway", "Route Codex traffic through the local gateway")
  .option("--gateway-url <url>", "Gateway base URL (defaults to the saved listener)", validateBaseUrl)
  .option("--no-fallback", "Disable automatic fallback")
  .option("--max-passes <count>", "Retry passes when all accounts hit quota", integerInRange(1), 2)
  .option("--retry-delay <seconds>", "Delay between retry passes in seconds", parseDelay, 0)
  .description("Run codex with OAuth fallback across accounts")
  .argument("[args...]", "Codex arguments (use -- before flags)")
  .action(async (args: string[], options: RunOptions) => {
    const baseDir = getBaseDir(program.opts().dataDir);
    if (options.gatewayUrl && !options.gateway) {
      throw new Error("--gateway-url requires --gateway.");
    }

    const registry = loadRegistry(baseDir);
    const orderedAccounts = getAccountOrder(registry);
    const codexArgs = normalizeCodexArgs(args, options.codex);

    if (orderedAccounts.length === 0) {
      process.stderr.write("No accounts registered. Use `cao add <name>` first.\n");
      process.exitCode = 1;
      return;
    }

    const resolvedAccounts = resolveAccounts(orderedAccounts, options.account);

    if (resolvedAccounts.length === 0) {
      process.stderr.write("No matching accounts found.\n");
      process.exitCode = 1;
      return;
    }

    await runWithFallback(options, baseDir, resolvedAccounts, codexArgs);
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unexpected failure.";
  process.stderr.write(`Error: ${message}\n`);
  process.exitCode ||= 1;
});

function resolveAccounts(ordered: string[], requested?: string): string[] {
  if (requested === undefined) {
    return ordered;
  }

  const normalized = validateAccountName(requested);

  if (ordered.includes(normalized)) {
    return [normalized];
  }

  return [];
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
  inspections: Pick<AccountInspection, "isDefault" | "name">[]
): Promise<string | undefined> {
  if (!process.stdin.isTTY) {
    throw new Error("No TTY available. Please provide an account name.");
  }

  process.stdout.write("Select an account:\n");
  for (const [index, inspection] of inspections.entries()) {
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

async function runWithFallback(
  options: RunOptions,
  baseDir: string,
  accounts: string[],
  codexArgs: string[]
): Promise<void> {
  const codexBin = options.codex;
  const gatewayUrl = options.gateway
    ? options.gatewayUrl ?? gatewayClientUrl(resolveGatewayConfig(loadGatewayConfig(baseDir)))
    : undefined;
  const fallbackEnabled = options.fallback && !options.gateway;
  const maxPasses = options.maxPasses;
  const retryDelayMs = options.retryDelay;

  if (options.gateway && gatewayUrl) {
    process.stderr.write(`Gateway routing enabled: ${gatewayUrl}\n`);
    if (options.fallback) {
      process.stderr.write("Gateway mode disables CLI fallback (handled by gateway).\n");
    }
  }

  for (let passIndex = 0; passIndex < maxPasses; passIndex += 1) {
    let lastExitCode = 1;

    for (const [index, name] of accounts.entries()) {
      const accountDir = ensureAccountDir(baseDir, name);
      ensureAccountConfig(accountDir);
      const attemptAtMs = Date.now();

      // In gateway mode, only the gateway knows which account handled a request.
      if (!options.gateway) {
        updateAccountStatus(baseDir, name, (previous) => ({
          ...previous,
          lastAttemptAtMs: attemptAtMs
        }));
      }

      process.stderr.write(`Using account: ${name}\n`);

      const result = await runCodexOnce(
        codexBin,
        codexArgs,
        accountDir,
        fallbackEnabled,
        gatewayUrl ? { OPENAI_BASE_URL: gatewayUrl } : {}
      );
      lastExitCode = result.exitCode;
      if (options.gateway || result.interrupted) {
        process.exitCode = result.exitCode;
        return;
      }

      if (result.exitCode === 0) {
        updateAccountStatus(baseDir, name, (previous) => ({
          ...previous,
          lastAttemptAtMs: attemptAtMs,
          lastSuccessAtMs: Date.now(),
          consecutiveFailures: 0,
          cooldownUntilMs: undefined,
          lastError: undefined
        }));
        return;
      }

      if (!fallbackEnabled || !result.quotaError) {
        updateAccountStatus(baseDir, name, (previous) => ({
          ...previous,
          lastAttemptAtMs: attemptAtMs,
          consecutiveFailures: (previous.consecutiveFailures ?? 0) + 1,
          cooldownUntilMs: undefined,
          lastError: `exit_code_${result.exitCode}`
        }));
        process.exitCode = result.exitCode;
        return;
      }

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

    if (passIndex === maxPasses - 1) {
      process.stderr.write("All accounts exhausted due to quota.\n");
      process.exitCode = lastExitCode;
      return;
    }
    process.stderr.write("All accounts hit quota. Rechecking...\n");
    if (retryDelayMs > 0) {
      await delay(retryDelayMs);
    }
  }
}

function parseDelay(seconds: string): number {
  const ms = Number(seconds) * 1000;
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(seconds) || !Number.isFinite(ms) || ms > 2_147_483_647) {
    throw new InvalidArgumentError("Expected a non-negative delay of at most 2147483.647 seconds.");
  }
  return Math.floor(ms);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
