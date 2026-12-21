import { Command } from "commander";

import { getBaseDir } from "./paths";
import { GatewayService } from "./service";

export function registerServiceCommands(program: Command): void {
  const service = program.command("service").description("Manage the CAO gateway service");
  const make = (): GatewayService => new GatewayService(getBaseDir(program.opts().dataDir));

  service.command("install").description("Install the systemd user service")
    .action(() => {
      process.stdout.write(`Service unit installed: ${make().install()}\n`);
    });
  service.command("uninstall").description("Remove the service unit without deleting account data")
    .action(() => {
      make().uninstall();
      process.stdout.write("Service unit removed. Account data was preserved.\n");
    });
  service.command("start").description("Start the gateway service")
    .action(async () => {
      process.stdout.write(`Service ${await make().start()}.\n`);
    });
  for (const action of ["stop", "restart", "enable", "disable"] as const) {
    service.command(action).description(`${action[0]!.toUpperCase() + action.slice(1)} the gateway service`)
      .action(() => {
        make()[action]();
        process.stdout.write(`Service ${action} completed.\n`);
      });
  }
  service.command("status").description("Show systemd service status")
    .action(() => {
      const result = make().status();
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      if (result.status !== 0) process.exitCode = result.status;
    });
  service.command("logs").description("Show recent service logs with credentials redacted")
    .action(() => {
      process.stdout.write(make().logs());
    });
  service.command("doctor").description("Check service and gateway configuration")
    .action(async () => {
      const issues = await make().doctor();
      for (const issue of issues) process.stdout.write(`- ${issue}\n`);
      if (issues.length === 0) process.stdout.write("Service doctor checks passed.\n");
      process.exitCode = issues.length > 0 ? 1 : 0;
    });
}
