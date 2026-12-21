import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeFileAtomic } from "../local_files";

const SHIM_MARKER = "# CAO GATEWAY SHIM";
const SHIM_HEADER = "#!/usr/bin/env bash\n" + SHIM_MARKER + "\n";

export interface ShimResult {
  shimPath: string;
  realCodexPath: string;
  inPath: boolean;
  rollback: () => void;
}

function getShimPath(): string {
  return path.join(os.homedir(), ".local", "bin", "codex");
}

function isShim(file: string): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return false;
  const fd = fs.openSync(file, "r");
  try {
    const header = Buffer.alloc(SHIM_HEADER.length);
    fs.readSync(fd, header);
    return header.toString() === SHIM_HEADER;
  } finally {
    fs.closeSync(fd);
  }
}

function shellLiteral(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export function enableGatewayShim(baseUrl: string): ShimResult {
  const shimPath = getShimPath();
  const existing = fs.lstatSync(shimPath, { throwIfNoEntry: false });
  if (existing && !isShim(shimPath)) {
    throw new Error("Refusing to replace an existing executable or link at " + shimPath);
  }
  const previous = existing ? fs.readFileSync(shimPath) : undefined;
  const directories = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
    .map((entry) => path.resolve(entry));
  const realCodexPath = resolveCodexPath(directories);
  const script = [
    SHIM_HEADER.trimEnd(),
    "REAL_CODEX=" + shellLiteral(realCodexPath),
    "export OPENAI_BASE_URL=" + shellLiteral(baseUrl),
    'exec "$REAL_CODEX" "$@"',
    ""
  ].join("\n");

  writeFileAtomic(shimPath, script, 0o755);
  return {
    shimPath,
    realCodexPath,
    inPath: directories.indexOf(path.dirname(shimPath)) >= 0 &&
      directories.indexOf(path.dirname(shimPath)) < directories.indexOf(path.dirname(realCodexPath)),
    rollback: () => {
      if (previous) {
        writeFileAtomic(shimPath, previous, 0o755);
      } else {
        disableGatewayShim();
      }
    }
  };
}

export function disableGatewayShim(): boolean {
  const shimPath = getShimPath();
  if (!isShim(shimPath)) return false;
  fs.unlinkSync(shimPath);
  return true;
}

function resolveCodexPath(directories: string[]): string {
  for (const directory of directories) {
    const candidate = path.join(directory, "codex");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const target = fs.realpathSync(candidate);
      if (fs.statSync(target).isFile() && !isShim(target)) return candidate;
    } catch {
      // A PATH entry can be missing, unreadable or a dangling symlink.
    }
  }
  throw new Error("No executable codex binary found on PATH outside the CAO shim.");
}
