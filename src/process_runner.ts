import { spawn } from "child_process";
import { waitForChild, type ChildExit } from "./child_exit";

import { OutputCapture } from "./output_capture";
import { isQuotaError } from "./quota_detector";

export interface RunResult extends ChildExit {
  quotaError: boolean;
}

export async function runCodexOnce(
  codexBin: string,
  codexArgs: string[],
  accountDir: string,
  captureOutput: boolean,
  envOverrides: Record<string, string | undefined> = {}
): Promise<RunResult> {
  const stderr = new OutputCapture();
  const env = {
    ...process.env,
    CODEX_HOME: accountDir,
    ...envOverrides
  };

  const child = spawn(codexBin, codexArgs, {
    env,
    stdio: captureOutput ? ["inherit", "pipe", "pipe"] : ["inherit", "inherit", "inherit"]
  });

  if (captureOutput && child.stdout) {
    child.stdout.pipe(process.stdout, { end: false });
  }

  if (captureOutput && child.stderr) {
    child.stderr.on("data", (chunk) => stderr.addChunk(chunk));
    child.stderr.pipe(process.stderr, { end: false });
  }

  try {
    const result = await waitForChild(child);
    return {
      ...result,
      // Standard output can contain generated prose, code and quoted error examples.
      quotaError: captureOutput && result.exitCode !== 0 && !result.interrupted &&
        isQuotaError(stderr.getText())
    };
  } catch (error) {
    process.stderr.write(`Failed to start codex: ${(error as Error).message}\n`);
    return { exitCode: 1, interrupted: false, quotaError: false };
  }
}
