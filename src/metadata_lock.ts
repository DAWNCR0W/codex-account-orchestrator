import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

const waitCell = new Int32Array(new SharedArrayBuffer(4));

function reclaimAbandonedLock(directory: string): void {
  try {
    const entries = fs.readdirSync(directory);
    if (entries.length === 0) {
      // A process can stop between mkdir and recording its PID, or during cleanup.
      if (Date.now() - fs.statSync(directory).mtimeMs > 10_000) fs.rmdirSync(directory);
      return;
    }

    const owner = entries[0];
    if (entries.length !== 1 || !owner || !/^[1-9]\d*-[a-f0-9-]{36}$/.test(owner)) return;
    try {
      process.kill(Number.parseInt(owner, 10), 0);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return;
    }
    // A competing writer may already have reclaimed it. Only remove this exact marker.
    fs.unlinkSync(path.join(directory, owner));
    fs.rmdirSync(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY") throw error;
  }
}

/** Serialize short synchronous read-modify-write operations across local CLI processes. */
export function withMetadataLock<T>(file: string, update: () => T): T {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const directory = file + ".lock";
  const owner = path.join(directory, process.pid + "-" + randomUUID());
  const deadline = performance.now() + 2500;
  while (true) {
    try {
      fs.mkdirSync(directory, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (performance.now() >= deadline) {
        throw new Error("Timed out waiting for another writer to finish updating " + path.basename(file));
      }
      reclaimAbandonedLock(directory);
      Atomics.wait(waitCell, 0, 0, 5);
    }
  }

  try {
    fs.writeFileSync(owner, "", { flag: "wx", mode: 0o600 });
    return update();
  } finally {
    fs.rmSync(owner, { force: true });
    fs.rmdirSync(directory);
  }
}
