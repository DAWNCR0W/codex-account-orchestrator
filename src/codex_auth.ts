import { spawn } from "child_process";
import { waitForChild, type ChildExit } from "./child_exit";

function runCodexCommand(
  codexBin: string,
  args: string[],
  accountDir: string,
  stdio: "inherit" | "ignore"
): Promise<ChildExit> {
  const child = spawn(codexBin, args, {
    env: { ...process.env, CODEX_HOME: accountDir },
    stdio
  });
  return waitForChild(child);
}

export async function isCodexLoggedIn(
  codexBin: string,
  accountDir: string
): Promise<boolean> {
  const result = await runCodexCommand(codexBin, ["login", "status"], accountDir, "ignore");
  if (result.interrupted) {
    process.exitCode = result.exitCode;
    throw new Error("Login status check interrupted.");
  }
  return result.exitCode === 0;
}

export async function runCodexLogin(
  codexBin: string,
  accountDir: string,
  useDeviceAuth: boolean
): Promise<number> {
  const args = useDeviceAuth ? ["login", "--device-auth"] : ["login"];
  const result = await runCodexCommand(codexBin, args, accountDir, "inherit");
  return result.exitCode;
}
