import { spawn } from "child_process";
import { constants } from "node:os";

import { OutputCapture } from "./output_capture";
import { isQuotaError } from "./quota_detector";

export interface RunResult {
  exitCode: number;
  quotaError: boolean;
}

export async function runCodexOnce(
  codexBin: string,
  codexArgs: string[],
  accountDir: string,
  captureOutput: boolean,
  envOverrides: Record<string, string | undefined> = {}
): Promise<RunResult> {
  const stdout = new OutputCapture();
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
    child.stdout.on("data", (chunk) => stdout.addChunk(chunk));
    child.stdout.pipe(process.stdout, { end: false });
  }

  if (captureOutput && child.stderr) {
    child.stderr.on("data", (chunk) => stderr.addChunk(chunk));
    child.stderr.pipe(process.stderr, { end: false });
  }

  return new Promise<RunResult>((resolve) => {
    child.once("close", (code, signal) => {
      const exitCode = code ?? (signal ? 128 + constants.signals[signal] : 1);
      resolve({
        exitCode,
        quotaError: captureOutput && exitCode !== 0 && !signal &&
          (isQuotaError(stderr.getText()) || isQuotaError(stdout.getText()))
      });
    });

    child.on("error", (error) => {
      process.stderr.write(`Failed to start codex: ${error.message}\n`);
      resolve({ exitCode: 1, quotaError: false });
    });
  });
}
