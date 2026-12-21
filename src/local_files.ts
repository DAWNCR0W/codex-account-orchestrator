import { randomUUID } from "node:crypto";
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
export function readMetadata(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) {
    return {};
  }

  const raw = fs.readFileSync(file, "utf8");
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      return parsed;
    }
  } catch {
    // Preserve invalid input below, without echoing parser messages or file contents.
  }
  const backup = `${file}.corrupt-${Date.now()}-${randomUUID()}`;
  fs.writeFileSync(backup, raw, { flag: "wx", mode: 0o600 });
  process.stderr.write(`Warning: ${path.basename(file)} was invalid and has been backed up to ${backup}.\n`);
  return {};
}
