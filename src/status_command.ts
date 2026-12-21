import { Command, InvalidArgumentError, Option } from "commander";

import { DEFAULT_HEALTH_OPTIONS, summarizeHealth, type HealthCheckOptions } from "./account_health";
import { inspectAccounts, type AccountInspection } from "./account_inspector";
import { integerInRange } from "./cli_values";
import { getBaseDir } from "./paths";
import {
  renderAccountCompact,
  renderAccountDetails,
  renderAccountDetailsJson,
  renderAccountPretty,
  renderAccountReportJson,
  renderAccountReportMarkdown,
  renderDoctorJson,
  renderDoctorReport
} from "./status_output";

type ReportFormat = "md" | "json";

interface StatusOptions extends HealthCheckOptions {
  json?: boolean;
  compact?: boolean;
  pretty?: boolean;
  full?: boolean;
  doctor?: boolean;
  report?: ReportFormat | true;
}

function reportFormat(value: string): ReportFormat {
  const format = value.toLowerCase();
  if (format === "md" || format === "json") {
    return format;
  }
  throw new InvalidArgumentError("Expected md or json.");
}

function withHealthOptions(command: Command): Command {
  return command
    .option("--json", "Output JSON")
    .option("--expires-within-hours <hours>", "Doctor warning window for expiry",
      integerInRange(1), DEFAULT_HEALTH_OPTIONS.expiresWithinHours)
    .option("--max-failures <count>", "Doctor warning threshold for consecutive failures",
      integerInRange(1), DEFAULT_HEALTH_OPTIONS.maxFailures);
}

function runDoctor(dir: string, options: StatusOptions): void {
  const invalidFiles: string[] = [];
  const inspections = inspectAccounts(dir, (file) => invalidFiles.push(file));
  const thresholds = {
    expiresWithinHours: options.expiresWithinHours,
    maxFailures: options.maxFailures
  };
  const summary = summarizeHealth(inspections, thresholds);
  const render = options.json ? renderDoctorJson : renderDoctorReport;
  render(inspections, summary, thresholds, invalidFiles);
  process.exitCode = invalidFiles.length || summary.errorCount ? 2 : summary.warnCount ? 1 : 0;
}

function runReport(inspections: AccountInspection[], format: ReportFormat): void {
  const render = format === "json" ? renderAccountReportJson : renderAccountReportMarkdown;
  render(inspections);
}

export function registerStatusCommands(program: Command): void {
  const baseDir = () => getBaseDir(program.opts().dataDir);

  withHealthOptions(program.command("status")
    .description("Show account status, health checks, and reports")
    .addOption(new Option("--compact", "Show one line per account")
      .conflicts(["pretty", "full", "json", "doctor", "report"]))
    .addOption(new Option("--pretty", "Render a framed dashboard")
      .conflicts(["full", "json", "doctor", "report"]))
    .addOption(new Option("--full", "Show verbose local details")
      .conflicts(["json", "doctor", "report"]))
    .addOption(new Option("--doctor", "Run health checks with exit codes").conflicts("report"))
    .option("--report [format]", "Generate a shareable report (md or json)", reportFormat))
    .action((options: StatusOptions, command: Command) => {
      if (options.doctor) {
        runDoctor(baseDir(), options);
        return;
      }
      if (["expiresWithinHours", "maxFailures"].some((key) => command.getOptionValueSource(key) === "cli")) {
        throw new Error("Health thresholds require --doctor.");
      }
      if (options.report === "md" && options.json) {
        throw new Error("Choose either Markdown or JSON for the report.");
      }
      const dir = baseDir();
      const inspections = inspectAccounts(dir);
      if (options.report) {
        runReport(inspections, options.report === "json" || options.json ? "json" : "md");
      } else if (options.json) {
        renderAccountDetailsJson(inspections);
      } else if (inspections.length === 0) {
        process.stdout.write("No accounts registered. Use `cao add <name>` first.\n");
      } else if (options.full) {
        renderAccountDetails(inspections);
      } else if (options.pretty || (!options.compact && process.stdout.isTTY)) {
        renderAccountPretty(inspections, dir);
      } else {
        renderAccountCompact(inspections);
      }
    });

  withHealthOptions(program.command("doctor")
    .description("Deprecated. Use `cao status --doctor` instead."))
    .action((options: StatusOptions) => {
      process.stderr.write("Warning: `cao doctor` is deprecated. Use `cao status --doctor`.\n");
      runDoctor(baseDir(), options);
    });

  program.command("report")
    .description("Deprecated. Use `cao status --report` instead.")
    .option("--format <format>", "Output format: md or json", reportFormat, "md")
    .action((options: { format: ReportFormat }) => {
      process.stderr.write("Warning: `cao report` is deprecated. Use `cao status --report`.\n");
      runReport(inspectAccounts(baseDir()), options.format);
    });
}
