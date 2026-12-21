import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeFileAtomic } from "../local_files";
import { configureProvider } from "./provider_config";

export function getCodexConfigPath(): string {
  return path.join(os.homedir(), ".codex", "config.toml");
}

function readRegularFile(file: string): string | undefined {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error("Expected a regular file at " + file);
  const bytes = fs.readFileSync(file);
  const content = bytes.toString("utf8");
  if (!bytes.equals(Buffer.from(content))) throw new Error("Expected valid UTF-8 at " + file);
  return content;
}

function fingerprint(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

// Older installations may have a backup alone, or only a fingerprint of the installed file.
function verifyBackup(state: string | undefined, original: string | undefined) {
  if (state === undefined) return undefined;
  const match = /^(existing|new) ([a-f0-9]{64})(?: ([a-f0-9]{64}))?$/.exec(state);
  if (!match || original === undefined || (match[1] === "new" && original.length > 0) ||
      (match[3] !== undefined && fingerprint(original) !== match[3])) {
    throw new Error("Missing or inconsistent Codex backup. Check config.toml.cao.bak and config.toml.cao.state.");
  }
  return { existed: match[1] === "existing", installed: match[2] };
}

export function enableGatewayConfig(update: { baseUrl: string }): void {
  const file = getCodexConfigPath();
  const backup = file + ".cao.bak";
  const state = file + ".cao.state";
  const current = readRegularFile(file);
  const original = readRegularFile(backup);
  const previous = readRegularFile(state);
  const initial = original === undefined;
  const record = verifyBackup(previous, original);
  const existed = record?.existed ?? (current !== undefined);

  if (!initial && (current === undefined || record?.installed !== fingerprint(current))) {
    throw new Error("Codex configuration changed since enable. Run cao gateway disable before enabling again.");
  }

  const source = original ?? current ?? "";
  const updated = configureProvider(source, update.baseUrl);
  if (initial) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(backup, current ?? "", { mode: 0o600, flag: "wx" });
  }
  try {
    writeFileAtomic(state, [existed ? "existing" : "new", fingerprint(updated), fingerprint(source)].join(" "));
    writeFileAtomic(file, updated);
  } catch (error) {
    if (initial) fs.rmSync(backup, { force: true });
    if (previous !== undefined) writeFileAtomic(state, previous);
    else fs.rmSync(state, { force: true });
    throw error;
  }
}

export function disableGatewayConfig(): boolean {
  const file = getCodexConfigPath();
  const backup = file + ".cao.bak";
  const state = file + ".cao.state";
  const original = readRegularFile(backup);
  const record = verifyBackup(readRegularFile(state), original);
  if (original === undefined) return false;

  const current = readRegularFile(file);
  // Older releases wrote a backup without a fingerprint. Preserve those files too.
  if (current !== undefined && current !== original && record?.installed !== fingerprint(current)) {
    const saved = file + ".cao-edits-" + randomUUID();
    fs.writeFileSync(saved, current, { flag: "wx", mode: 0o600 });
    process.stderr.write("Warning: saved the modified Codex configuration to " + saved + ".\n");
  }
  if (record?.existed === false) fs.rmSync(file, { force: true });
  else writeFileAtomic(file, original);
  fs.unlinkSync(backup);
  fs.rmSync(state, { force: true });
  return true;
}
