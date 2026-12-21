import { Command, Option } from "commander";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";

import { inspectAccounts } from "../account_inspector";
import { integerInRange } from "../cli_values";
import { withMetadataLock } from "../metadata_lock";
import { getBaseDir } from "../paths";
import { formatTimestampWithRelative } from "../status_output";
import { disableGatewayConfig, enableGatewayConfig, getCodexConfigPath } from "./codex_config";
import { AccountPool } from "./account_pool";
import { gatewayClientUrl, loadGatewayConfig, resolveGatewayConfig, saveGatewayConfig, validateBaseUrl } from "./gateway_config";
import { startGatewayServer } from "./server";
import { disableGatewayShim, enableGatewayShim } from "./codex_shim";
import type { GatewayConfig } from "./gateway_config";
import { applyLaunchctlEnv } from "./launchctl_env";

interface StartOptions extends Partial<GatewayConfig> {
  bind?: string;
  timeoutMs?: number;
  upstreamRetries?: number;
  passthroughAuth?: boolean;
  appEnv: boolean;
  save?: boolean;
}

function startConfig(baseDir: string, options: StartOptions): GatewayConfig {
  const { bind, timeoutMs, upstreamRetries, passthroughAuth, appEnv, save, ...overrides } = options;
  if (bind !== undefined) overrides.bindAddress = bind;
  if (timeoutMs !== undefined) overrides.requestTimeoutMs = timeoutMs;
  if (upstreamRetries !== undefined) overrides.upstreamMaxRetries = upstreamRetries;
  if (passthroughAuth) overrides.overrideAuth = false;
  return resolveGatewayConfig({ ...loadGatewayConfig(baseDir), ...overrides });
}

export function registerGatewayCommands(program: Command): void {
  const gateway = program.command("gateway").description("Manage CAO gateway");
  // The shim and Codex configuration are shared even when --data-dir differs.
  const installation = path.join(os.homedir(), ".cao-gateway-install");
  const nonNegative = integerInRange(0, 2_147_483_647);

  gateway
    .command("start")
    .description("Start the local gateway. Explicit options override gateway.json.")
    .option("--bind <address>", "Loopback address (default 127.0.0.1)")
    .option("--port <port>", "Port (default 4319)", integerInRange(1, 65535))
    .option("--base-url <url>", "Upstream base URL", validateBaseUrl)
    .option("--cooldown-seconds <seconds>", "Cooldown for quota-hit accounts", nonNegative)
    .option("--max-retry-passes <count>", "Max retry passes per request", nonNegative)
    .option("--timeout-ms <ms>", "Upstream response and stream idle timeout in milliseconds", integerInRange(1000, 2_147_483_647))
    .option("--max-request-bytes <bytes>", "Body size limit (default 64 MiB)", integerInRange(1, 2_147_483_647))
    .option("--upstream-retries <count>", "Retries for transient GET, HEAD and OPTIONS failures", nonNegative)
    .option("--upstream-retry-base-ms <ms>", "Base delay for upstream retries", nonNegative)
    .option("--upstream-retry-max-ms <ms>", "Max delay for upstream retries", nonNegative)
    .option("--upstream-retry-jitter-ms <ms>", "Jitter for upstream retries", nonNegative)
    .addOption(new Option("--passthrough-auth", "Leave Authorization unchanged").conflicts("overrideAuth"))
    .option("--override-auth", "Restore the default Authorization handling")
    .option("--no-app-env", "Skip OPENAI_BASE_URL export for GUI apps (macOS only)")
    .option("--save", "Persist the effective settings after startup")
    .action(async (options: StartOptions) => {
      const baseDir = getBaseDir(program.opts().dataDir);
      const config = startConfig(baseDir, options);
      const pool = AccountPool.loadFromRegistry(baseDir);
      if (pool.getAccounts().length === 0) {
        throw new Error("No usable account files found. Run `cao add` first.");
      }

      const server = startGatewayServer(pool, config);
      await once(server, "listening");
      try {
        if (options.save) saveGatewayConfig(config, baseDir);
      } catch (error) {
        server.close();
        throw error;
      }

      const clientUrl = gatewayClientUrl(config);
      const appEnv = options.appEnv && process.platform === "darwin"
        ? applyLaunchctlEnv("OPENAI_BASE_URL", clientUrl)
        : undefined;
      let stopping = false;
      const stop = (): void => {
        if (stopping) return;
        stopping = true;
        appEnv?.restore();
        const deadline = setTimeout(() => server.closeAllConnections(), 5000);
        deadline.unref();
        server.close(() => {
          clearTimeout(deadline);
          process.stdout.write("Gateway stopped.\n");
        });
        server.closeIdleConnections();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      process.on("SIGHUP", stop);
      server.on("error", () => {
        process.stderr.write("Gateway server error.\n");
        process.exitCode = 1;
        stop();
      });

      process.stdout.write(`Gateway started on ${clientUrl} (upstream ${new URL(config.baseUrl).origin})\n`);
      if (appEnv?.applied) {
        process.stdout.write("Exported OPENAI_BASE_URL for GUI apps. Restart Codex Desktop to apply it.\n");
      } else if (appEnv) {
        process.stderr.write("Warning: failed to export OPENAI_BASE_URL via launchctl.\n");
      }
    });

  gateway
    .command("status")
    .description("Show gateway config and account readiness")
    .action(() => {
      const baseDir = getBaseDir(program.opts().dataDir);
      const config = resolveGatewayConfig(loadGatewayConfig(baseDir));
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
    .option("--base-url <url>", "Gateway base URL (defaults to the saved listener)", validateBaseUrl)
    .action((options: { baseUrl?: string }) => {
      const baseDir = getBaseDir(program.opts().dataDir);
      const baseUrl = options.baseUrl ?? gatewayClientUrl(resolveGatewayConfig(loadGatewayConfig(baseDir)));
      const result = withMetadataLock(installation, () => {
        const shim = enableGatewayShim(baseUrl);
        try {
          enableGatewayConfig({ baseUrl });
          return shim;
        } catch (error) {
          shim.rollback();
          throw error;
        }
      });
      process.stdout.write(`Codex config updated: ${getCodexConfigPath()}\n`);
      process.stdout.write(`Codex shim installed: ${result.shimPath}\n`);
      process.stdout.write(`Real codex: ${result.realCodexPath}\n`);
      if (!result.inPath) {
        process.stdout.write(
          `Warning: ${path.dirname(result.shimPath)} must come before the Codex binary on PATH.\n`
        );
      }
    });

  gateway
    .command("disable")
    .description("Remove the codex shim and restore config backup if present")
    .action(() => {
      const { restored, removed } = withMetadataLock(installation, () => ({
        restored: disableGatewayConfig(),
        removed: disableGatewayShim()
      }));
      if (restored) process.stdout.write(`Codex config restored: ${getCodexConfigPath()}\n`);
      process.stdout.write(removed ? "Codex shim removed.\n" : "No codex shim found.\n");
    });
}
