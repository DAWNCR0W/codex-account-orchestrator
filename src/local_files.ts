import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Replace a file only after its complete contents have been written on the same filesystem. */
export function writeFileAtomic(file: string, data: string | Buffer, mode = 0o600): void {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.cao-${randomUUID()}.tmp`);
  const descriptor = fs.openSync(temporary, "wx", mode);
  try {
    try {
      fs.writeFileSync(descriptor, data);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function writeJsonFile(file: string, data: unknown): void {
  writeFileAtomic(file, JSON.stringify(data, null, 2) + "\n");
}

/** Only CAO-owned metadata files use recovery copies. Never back up login data here. */
export function readMetadata(
  file: string,
  valid: (data: Record<string, unknown>) => boolean = () => true,
  onInvalid?: (name: string) => void
): Record<string, unknown> {
  if (!fs.existsSync(file)) {
    return {};
  }

  const raw = fs.readFileSync(file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    // Preserve invalid input below, without echoing parser messages or file contents.
  }
  if (isRecord(parsed) && valid(parsed)) return parsed;

  // Polling status repeatedly should retain just one copy of each corrupt revision.
  let backup = file + ".corrupt-" + createHash("sha256").update(raw).digest("hex");
  try {
    fs.writeFileSync(backup, raw, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!fs.lstatSync(backup).isFile() || !fs.readFileSync(backup).equals(raw)) {
      backup += "-" + randomUUID();
      fs.writeFileSync(backup, raw, { flag: "wx", mode: 0o600 });
    }
  }
  const name = path.basename(file);
  onInvalid?.(name);
  process.stderr.write(`Warning: ${name} was invalid and has been backed up to ${backup}.\n`);
  return {};
}
