import type { ChildProcess } from "node:child_process";
import { constants } from "node:os";

export interface ChildExit {
  exitCode: number;
  interrupted: boolean;
}

/** Forward signals sent to the wrapper alone, even when the child handles them and exits cleanly. */
export async function waitForChild(child: ChildProcess): Promise<ChildExit> {
  let requested: NodeJS.Signals | undefined;
  const forward = (signal: NodeJS.Signals): void => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    requested ??= signal;
    child.kill(signal);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, forward);
  try {
    return await new Promise<ChildExit>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        const stoppedBy = requested ?? signal;
        resolve({
          exitCode: stoppedBy ? 128 + constants.signals[stoppedBy] : code ?? 1,
          interrupted: Boolean(stoppedBy)
        });
      });
    });
  } finally {
    for (const signal of signals) process.off(signal, forward);
  }
}
