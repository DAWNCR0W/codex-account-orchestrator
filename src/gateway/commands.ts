import { Command, Option } from "commander";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import os from "node:os";
import path from "node:path";

import { inspectAccounts } from "../account_inspector";
import { integerInRange } from "../cli_values";
import { withMetadataLock } from "../metadata_lock";
import { getBaseDir } from "../paths";
import { formatTimestampWithRelative } from "../status_output";
import { remainingPercent, usagePercent, usageSpread } from "../usage";
import { disableGatewayConfig, enableGatewayConfig, getCodexConfigPath } from "./codex_config";
import { AccountPool } from "./account_pool";
import {
  addGatewayClient,
  removeGatewayClient,
  revokeGatewayClient,
  rotateGatewayClient
} from "./client_auth_store";
import { gatewayClientUrl, getGatewayConfigPath, loadGatewayConfig, resolveGatewayConfig, saveGatewayConfig, validateBaseUrl } from "./gateway_config";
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
    .description("Start the gateway. Explicit options override gateway.json.")
    .option("--bind <address>", "Loopback address or private address in remote mode (default 127.0.0.1)")
    .option("--port <port>", "Port (default 4319)", integerInRange(1, 65535))
    .option("--base-url <url>", "Upstream base URL", validateBaseUrl)
    .option("--remote", "Enable authenticated remote gateway mode")
    .option("--max-connections <count>", "Maximum concurrent connections", integerInRange(1, 2_147_483_647))
    .option("--trust-forwarded-for", "Trust X-Forwarded-For from the configured reverse proxy")
    .option("--balanced", "Balance requests using live account usage")
    .option("--codex <path>", "Codex binary for Balanced usage lookups")
    .option("--usage-refresh-ms <ms>", "Minimum time between Balanced usage lookups (0 = every request)", nonNegative)
    .option("--usage-timeout-ms <ms>", "Timeout for each Balanced usage lookup", integerInRange(1000, 2_147_483_647))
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

      const server = startGatewayServer(pool, config, () => {
        const saved = loadGatewayConfig(baseDir);
        return saved.remote ? saved.clients ?? [] : [];
      });
      await once(server, "listening");
      try {
        if (options.save) {
          withMetadataLock(getGatewayConfigPath(baseDir), () => {
            const latest = startConfig(baseDir, options);
            if (!isDeepStrictEqual(latest, config)) {
              throw new Error("Gateway settings changed during startup. Retry with the current configuration.");
            }
            saveGatewayConfig(config, baseDir);
          });
        }
      } catch (error) {
        server.close();
        throw error;
      }

      const clientUrl = gatewayClientUrl(config);
      const appEnv = !config.remote && options.appEnv && process.platform === "darwin"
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

  const auth = gateway.command("auth").description("Manage remote gateway clients");
  const authBaseDir = () => getBaseDir(program.opts().dataDir);
  const editClients = <T>(edit: (baseDir: string) => T): T => {
    const dir = authBaseDir();
    return withMetadataLock(getGatewayConfigPath(dir), () => edit(dir));
  };
  auth.command("add")
    .argument("<id>", "Client ID")
    .requiredOption("--ips <addresses>", "Comma-separated allowed client IP addresses")
    .action((id: string, options: { ips: string }) => {
      const ips = options.ips.split(",").map((value) => value.trim()).filter(Boolean);
      if (ips.length === 0) throw new Error("At least one client IP address is required.");
      const file = editClients((dir) => addGatewayClient(dir, id, ips));
      process.stdout.write(`Client credential written: ${file}\n`);
      process.stdout.write("Transfer the credential file securely; the token was not printed.\n");
    });
  auth.command("rotate")
    .argument("<id>", "Client ID")
    .action((id: string) => {
      const file = editClients((dir) => rotateGatewayClient(dir, id));
      process.stdout.write(`Client credential rotated: ${file}\n`);
    });
  auth.command("revoke")
    .argument("<id>", "Client ID")
    .action((id: string) => {
      editClients((dir) => revokeGatewayClient(dir, id));
      process.stdout.write(`Client revoked: ${id}\n`);
    });
  auth.command("remove")
    .argument("<id>", "Client ID")
    .action((id: string) => {
      editClients((dir) => removeGatewayClient(dir, id));
      process.stdout.write(`Client removed: ${id}\n`);
    });
  auth.command("list").action(() => {
    const config = loadGatewayConfig(authBaseDir());
    for (const client of config.clients ?? []) {
      process.stdout.write(
        `${client.id} | ips=${client.allowedIps.join(",") || "any"} | ${client.revoked ? "revoked" : "active"}\n`
      );
    }
  });

  gateway
    .command("status")
    .description("Show gateway config and account readiness")
    .option("--json", "Output JSON")
    .action((options: { json?: boolean }) => {
      const baseDir = getBaseDir(program.opts().dataDir);
      const config = resolveGatewayConfig(loadGatewayConfig(baseDir));
      const pool = AccountPool.loadFromRegistry(baseDir);
      const inspections = inspectAccounts(baseDir);
      const inspectionsByName = new Map(inspections.map((inspection) => [inspection.name, inspection]));
      const nowMs = Date.now();
      const accounts = pool.getAccounts().map((account) => {
        const inspection = inspectionsByName.get(account.name);
        return {
          name: account.name,
          status: account.cooldownUntilMs > nowMs ? "cooldown" : "ready",
          tokenExpiresAtMs: inspection?.tokenDetails?.expiresAtMs ?? null,
          lastRefreshAtMs: inspection?.lastRefreshAtMs ?? null,
          consecutiveFailures: account.consecutiveFailures,
          lastError: account.lastError ?? null
        };
      });
      if (options.json) {
        process.stdout.write(JSON.stringify({
          version: require("../../package.json").version,
          bindAddress: config.bindAddress,
          port: config.port,
          upstream: config.baseUrl,
          remote: config.remote,
          clients: config.clients.map((client) => ({
            id: client.id,
            allowedIps: client.allowedIps,
            revoked: client.revoked === true
          })),
          overrideAuth: config.overrideAuth,
          maxConnections: config.maxConnections,
          accounts
        }, null, 2) + "\n");
        return;
      }

      process.stdout.write(`Bind: ${config.bindAddress}:${config.port}\n`);
      process.stdout.write(`Upstream: ${config.baseUrl}\n`);
      process.stdout.write(`Remote: ${config.remote ? "yes" : "no"}\n`);
      process.stdout.write(`Clients: ${config.clients.length}\n`);
      process.stdout.write(`Balanced: ${config.balanced ? "yes" : "no"}\n`);
      process.stdout.write(`Override auth: ${config.overrideAuth ? "yes" : "no"}\n`);
      process.stdout.write(`Accounts: ${pool.getAccounts().length}\n`);
      const spread = usageSpread(pool.getAccounts().map((account) => account.usage));
      if (spread !== undefined) process.stdout.write(`Usage spread: ${spread}%\n`);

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
        const usage = account.usage;
        const used = usagePercent(usage);
        const remaining = remainingPercent(usage);
        if (!usage || used === undefined || remaining === undefined) continue;
        process.stdout.write(
          `  usage: ${used}% | remaining: ${remaining}% | observed_at: ${new Date(usage.observedAtMs).toISOString()}\n`
        );
        for (const window of usage.windows) {
          const resetsAt = window.resetsAt === null
            ? "unknown"
            : new Date(window.resetsAt * 1000).toISOString();
          process.stdout.write(
            `  ${window.kind}: used=${window.usedPercent}% | window_minutes=${window.windowDurationMins ?? "unknown"} | resets_at=${resetsAt}\n`
          );
        }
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
