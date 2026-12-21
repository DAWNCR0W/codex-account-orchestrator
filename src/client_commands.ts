import { Command } from "commander";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ClientStore } from "./client_store";
import { getCodexConfigPath } from "./gateway/codex_config";
import { withMetadataLock } from "./metadata_lock";

export function registerClientCommands(program: Command): void {
  const client = program.command("client").description("Manage remote CAO client providers");
  const make = (): ClientStore => new ClientStore(getCodexConfigPath());
  const installation = path.join(os.homedir(), ".cao-gateway-install");
  const defaultTokenFile = path.join(os.homedir(), ".config", "cao-dev2", "client.key");

  client.command("add")
    .argument("<name>", "Provider and profile name")
    .requiredOption("--url <url>", "Remote gateway base URL")
    .option("--token-file <path>", "Owner-only client credential file", defaultTokenFile)
    .option("--display-name <name>", "Provider display name")
    .action((name: string, options: { url: string; tokenFile: string; displayName?: string }) => {
      const store = make();
      withMetadataLock(installation, () => store.add({
        name,
        baseUrl: options.url,
        tokenFile: path.resolve(options.tokenFile),
        ...(options.displayName ? { displayName: options.displayName } : {})
      }));
      process.stdout.write(`Codex config updated: ${getCodexConfigPath()}\n`);
      process.stdout.write(`Codex profile written: ${path.join(path.dirname(getCodexConfigPath()), `${name}.config.toml`)}\n`);
      process.stdout.write("Client credential was referenced by path and was not copied into config.toml.\n");
    });
  client.command("list").action(() => {
    for (const provider of make().list()) {
      process.stdout.write(`${provider.name} | ${provider.baseUrl} | credential=${provider.tokenFile ?? "unknown"}\n`);
    }
  });
  client.command("status").action(() => {
    for (const provider of make().list()) {
      const credential = provider.tokenFile && fs.existsSync(provider.tokenFile) ? "present" : "missing";
      process.stdout.write(`${provider.name} | ${provider.baseUrl} | credential=${credential}\n`);
    }
  });
  client.command("test")
    .argument("<name>", "Provider name")
    .action(async (name: string) => {
      const status = await make().test(name);
      process.stdout.write(`Gateway health status: ${status}\n`);
      if (status !== 200) process.exitCode = 1;
    });
  client.command("remove")
    .argument("<name>", "Provider name")
    .action((name: string) => {
      withMetadataLock(installation, () => make().remove(name));
      process.stdout.write(`Codex client provider removed: ${name}\n`);
    });
  client.command("doctor").action(async () => {
    const store = make();
    const issues: string[] = [];
    const providers = store.list();
    if (providers.length === 0) issues.push("No CAO client provider is configured.");
    for (const provider of providers) {
      try {
        const status = await store.test(provider.name);
        if (status !== 200) issues.push(`${provider.name}: gateway returned ${status}.`);
      } catch (error) {
        issues.push(`${provider.name}: ${(error as Error).message}`);
      }
    }
    for (const issue of issues) process.stdout.write(`- ${issue}\n`);
    if (issues.length === 0) process.stdout.write("Client doctor checks passed.\n");
    process.exitCode = issues.length > 0 ? 1 : 0;
  });
}
