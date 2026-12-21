import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeFileAtomic } from "../local_files";

export function getCodexConfigPath(): string {
  return path.join(os.homedir(), ".codex", "config.toml");
}

function readRegularFile(file: string): string | undefined {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error("Expected a regular file at " + file);
  return fs.readFileSync(file, "utf8");
}

function fingerprint(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function enableGatewayConfig(update: { baseUrl: string }): void {
  const file = getCodexConfigPath();
  const backup = file + ".cao.bak";
  const state = file + ".cao.state";
  const current = readRegularFile(file);
  const original = readRegularFile(backup);
  const previous = readRegularFile(state);
  const initial = original === undefined;
  const existed = initial ? current !== undefined : !previous?.startsWith("new ");

  if (!initial && (!previous || current === undefined || previous !== stamp(existed, current))) {
    throw new Error("Codex configuration changed since enable. Run cao gateway disable before enabling again.");
  }

  const updated = configureProvider(original ?? current ?? "", update.baseUrl);
  if (initial) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(backup, current ?? "", { mode: 0o600, flag: "wx" });
  }
  try {
    writeFileAtomic(state, stamp(existed, updated));
    writeFileAtomic(file, updated);
  } catch (error) {
    if (initial) fs.rmSync(backup, { force: true });
    if (previous !== undefined) writeFileAtomic(state, previous);
    else fs.rmSync(state, { force: true });
    throw error;
  }
}

function stamp(existed: boolean, content: string): string {
  return (existed ? "existing " : "new ") + fingerprint(content);
}

export function disableGatewayConfig(): boolean {
  const file = getCodexConfigPath();
  const backup = file + ".cao.bak";
  const state = file + ".cao.state";
  const original = readRegularFile(backup);
  if (original === undefined) return false;

  const current = readRegularFile(file);
  const previous = readRegularFile(state);
  const created = previous?.startsWith("new ") && original === "";
  // Older releases wrote a backup without a fingerprint. Preserve those files too.
  if (current !== undefined && current !== original && previous !== stamp(!created, current)) {
    const saved = file + ".cao-edits-" + randomUUID();
    fs.writeFileSync(saved, current, { flag: "wx", mode: 0o600 });
    process.stderr.write("Warning: saved the modified Codex configuration to " + saved + ".\n");
  }
  if (created) fs.rmSync(file, { force: true });
  else writeFileAtomic(file, original);
  fs.unlinkSync(backup);
  fs.rmSync(state, { force: true });
  return true;
}

// Edit only root settings and the OpenAI provider. Profile settings are independent.
function configureProvider(original: string, baseUrl: string): string {
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  const lines = original.split(/\r?\n/);
  const section = /^\s*\[/;
  const provider = /^\s*\[\s*model_providers\s*\.\s*openai\s*\]\s*(?:#.*)?$/;
  const firstSection = lines.findIndex((line) => section.test(line));
  const root = lines.slice(0, firstSection < 0 ? lines.length : firstSection);
  const model = root.findIndex((line) => /^\s*model_provider\s*=/.test(line));
  if (model < 0) lines.unshift('model_provider = "openai"');
  else lines[model] = 'model_provider = "openai"';

  let start = lines.findIndex((line) => provider.test(line));
  if (start < 0) {
    if (lines.at(-1) !== "") lines.push("");
    start = lines.push("[model_providers.openai]") - 1;
  }
  const next = lines.findIndex((line, index) => index > start && section.test(line));
  const end = next === -1 ? lines.length : next;
  const block = lines.slice(start + 1, end);
  const url = block.findIndex((line) => /^\s*base_url\s*=/.test(line));
  const entry = "base_url = " + JSON.stringify(baseUrl);
  if (url < 0) block.unshift(entry);
  else block[url] = entry;
  if (!block.some((line) => /^\s*name\s*=/.test(line))) block.unshift('name = "OpenAI"');
  lines.splice(start + 1, end - start - 1, ...block);
  return lines.join(newline).trimEnd() + newline;
}
