import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { writeFileAtomic } from "./local_files";
import { loadGatewayConfig, resolveGatewayConfig } from "./gateway/gateway_config";

const UNIT_MARKER = "# Managed by CAO.";

export interface ServiceResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type ServiceRunner = (command: string, args: string[]) => ServiceResult;

export interface GatewayServiceOptions {
  runner?: ServiceRunner;
  unitPath?: string;
  cliPath?: string;
  systemctlPath?: string;
  journalctlPath?: string;
  skipPortCheck?: boolean;
}

function defaultRunner(command: string, args: string[]): ServiceResult {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
    env: process.env
  });
  if (result.error) throw new Error(`Unable to run ${path.basename(command)}: ${result.error.message}`);
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function quoteUnit(value: string): string {
  return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function redact(value: string): string {
  return value
    .replace(/Bearer\s+\S+/g, "Bearer <redacted>")
    .replace(/((?:token|secret|password|authorization)\s*[:=]\s*)\S+/gi, "$1<redacted>");
}

export class GatewayService {
  private readonly baseDir: string;
  private readonly runner: ServiceRunner;
  private readonly unitPath: string;
  private readonly unitName: string;
  private readonly cliPath: string;
  private readonly systemctlPath: string;
  private readonly journalctlPath: string;
  private readonly skipPortCheck: boolean;

  constructor(baseDir: string, options: GatewayServiceOptions = {}) {
    this.baseDir = baseDir;
    this.runner = options.runner ?? defaultRunner;
    const configHome = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
    this.unitPath = options.unitPath ?? path.join(configHome, "systemd", "user", "cao-gateway.service");
    this.unitName = path.basename(this.unitPath);
    this.cliPath = options.cliPath ?? path.resolve(process.argv[1] ?? "cli_main.js");
    this.systemctlPath = options.systemctlPath ?? "systemctl";
    this.journalctlPath = options.journalctlPath ?? "journalctl";
    this.skipPortCheck = options.skipPortCheck ?? false;
  }

  private run(command: string, args: string[]): ServiceResult {
    return this.runner(command, args);
  }

  private systemctl(args: string[]): ServiceResult {
    return this.run(this.systemctlPath, ["--user", ...args]);
  }

  private checked(result: ServiceResult, action: string): ServiceResult {
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout).trim().split("\n")[0] || `exit ${result.status}`;
      throw new Error(`Service ${action} failed: ${redact(detail)}`);
    }
    return result;
  }

  private unitContents(): string {
    return [
      UNIT_MARKER,
      "[Unit]",
      "Description=CAO gateway",
      "After=network-online.target",
      "Wants=network-online.target",
      "",
      "[Service]",
      "Type=simple",
      `ExecStart=${quoteUnit(process.execPath)} ${quoteUnit(this.cliPath)} --data-dir ${quoteUnit(this.baseDir)} gateway start --no-app-env`,
      "Restart=on-failure",
      "RestartSec=5",
      "TimeoutStopSec=15",
      "NoNewPrivileges=true",
      "PrivateTmp=true",
      "",
      "[Install]",
      "WantedBy=default.target",
      ""
    ].join("\n");
  }

  install(): string {
    const previous = fs.existsSync(this.unitPath) ? fs.readFileSync(this.unitPath, "utf8") : undefined;
    if (previous !== undefined && !previous.startsWith(UNIT_MARKER + "\n")) {
      throw new Error("Refusing to overwrite an unmanaged systemd unit: " + this.unitPath);
    }
    fs.mkdirSync(path.dirname(this.unitPath), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.unitPath, this.unitContents(), 0o600);
    try {
      this.checked(this.systemctl(["daemon-reload"]), "daemon-reload");
    } catch (error) {
      if (previous === undefined) fs.rmSync(this.unitPath, { force: true });
      else writeFileAtomic(this.unitPath, previous, 0o600);
      throw error;
    }
    return this.unitPath;
  }

  uninstall(): void {
    if (fs.existsSync(this.unitPath)) {
      const contents = fs.readFileSync(this.unitPath, "utf8");
      if (!contents.startsWith(UNIT_MARKER + "\n")) throw new Error("Refusing to remove an unmanaged systemd unit.");
      this.systemctl(["stop", this.unitName]);
      this.systemctl(["disable", this.unitName]);
      fs.rmSync(this.unitPath, { force: true });
      this.checked(this.systemctl(["daemon-reload"]), "daemon-reload");
    }
  }

  async start(): Promise<string> {
    if (this.isActive()) return "already running";
    if (!this.skipPortCheck) await this.assertPortAvailable();
    this.checked(this.systemctl(["start", this.unitName]), "start");
    return "started";
  }

  stop(): void {
    this.checked(this.systemctl(["stop", this.unitName]), "stop");
  }

  restart(): void {
    this.checked(this.systemctl(["restart", this.unitName]), "restart");
  }

  enable(): void {
    this.checked(this.systemctl(["enable", this.unitName]), "enable");
  }

  disable(): void {
    this.checked(this.systemctl(["disable", this.unitName]), "disable");
  }

  isActive(): boolean {
    return this.systemctl(["is-active", "--quiet", this.unitName]).status === 0;
  }

  status(): ServiceResult {
    return this.systemctl(["status", "--no-pager", "--full", this.unitName]);
  }

  logs(): string {
    const result = this.run(this.journalctlPath, [
      "--user", "-u", this.unitName, "--no-pager", "-n", "100"
    ]);
    if (result.status !== 0) throw new Error(`Service logs failed: ${redact(result.stderr.trim())}`);
    return redact(result.stdout);
  }

  async assertPortAvailable(): Promise<void> {
    const config = resolveGatewayConfig(loadGatewayConfig(this.baseDir));
    await new Promise<void>((resolve, reject) => {
      const server = net.createServer();
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE") reject(new Error(`Gateway port ${config.port} is already in use.`));
        else reject(error);
      });
      server.listen(config.port, config.bindAddress, () => server.close(() => resolve()));
    });
  }

  async doctor(): Promise<string[]> {
    const issues: string[] = [];
    if (!fs.existsSync(this.unitPath)) issues.push("systemd unit is not installed.");
    try {
      resolveGatewayConfig(loadGatewayConfig(this.baseDir));
    } catch (error) {
      issues.push((error as Error).message);
    }
    const active = this.isActive();
    if (!active) {
      issues.push("gateway service is not active.");
      if (!this.skipPortCheck) {
        try {
          await this.assertPortAvailable();
        } catch (error) {
          issues.push((error as Error).message);
        }
      }
    }
    return issues;
  }
}
