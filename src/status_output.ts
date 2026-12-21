import { DEFAULT_HEALTH_OPTIONS, summarizeHealth, type HealthCheckOptions } from "./account_health";
import type { AccountInspection } from "./account_inspector";

// The shareable report is an allowlist. Local diagnostics extend it with private details.
function toReportRecord(
  inspection: AccountInspection,
  referenceMs: number
): Record<string, unknown> {
  const status = inspection.status ?? {};
  const tokenExpiresAtMs = inspection.tokenDetails?.expiresAtMs;
  const cooldownUntilMs = status.cooldownUntilMs;
  const cooldownRemainingMs =
    cooldownUntilMs && cooldownUntilMs > referenceMs ? cooldownUntilMs - referenceMs : 0;

  return {
    name: inspection.name,
    isDefault: inspection.isDefault,
    loggedIn: inspection.loggedIn,
    tokenExpiresAtMs: tokenExpiresAtMs ?? null,
    tokenExpiresAtIso: tokenExpiresAtMs !== undefined ? new Date(tokenExpiresAtMs).toISOString() : null,
    tokenExpiresInMs: tokenExpiresAtMs !== undefined ? Math.max(0, tokenExpiresAtMs - referenceMs) : null,
    lastRefreshAtMs: inspection.lastRefreshAtMs ?? null,
    lastRefreshAtIso: inspection.lastRefreshAtMs
      ? new Date(inspection.lastRefreshAtMs).toISOString()
      : null,
    lastAttemptAtMs: status.lastAttemptAtMs ?? null,
    lastAttemptAtIso: status.lastAttemptAtMs
      ? new Date(status.lastAttemptAtMs).toISOString()
      : null,
    lastSuccessAtMs: status.lastSuccessAtMs ?? null,
    lastSuccessAtIso: status.lastSuccessAtMs
      ? new Date(status.lastSuccessAtMs).toISOString()
      : null,
    lastQuotaAtMs: status.lastQuotaAtMs ?? null,
    lastQuotaAtIso: status.lastQuotaAtMs
      ? new Date(status.lastQuotaAtMs).toISOString()
      : null,
    cooldownUntilMs: cooldownUntilMs ?? null,
    cooldownUntilIso: cooldownUntilMs
      ? new Date(cooldownUntilMs).toISOString()
      : null,
    cooldownRemainingMs,
    consecutiveFailures: status.consecutiveFailures ?? 0
  };
}

export function renderAccountDetails(inspections: AccountInspection[], referenceMs = Date.now()): void {
  const indent = "  ";

  for (const inspection of inspections) {
    const marker = inspection.isDefault ? "*" : " ";
    const status = inspection.status ?? {};
    const loginStatus = inspection.loggedIn ? "logged-in" : "not-logged-in";

    process.stdout.write(`${marker} ${inspection.name}\n`);
    process.stdout.write(`${indent}status: ${loginStatus}\n`);
    process.stdout.write(`${indent}account_id: ${inspection.accountId ?? "(unknown)"}\n`);
    process.stdout.write(
      `${indent}organization_id: ${inspection.tokenDetails?.organizationId ?? "(unknown)"}\n`
    );
    process.stdout.write(
      `${indent}token_expires_at: ${formatTimestampWithRelative(
        inspection.tokenDetails?.expiresAtMs,
        referenceMs
      )}\n`
    );
    process.stdout.write(
      `${indent}last_refresh_at: ${formatTimestampWithRelative(inspection.lastRefreshAtMs, referenceMs)}\n`
    );
    process.stdout.write(
      `${indent}last_attempt_at: ${formatTimestampWithRelative(status.lastAttemptAtMs, referenceMs)}\n`
    );
    process.stdout.write(
      `${indent}last_success_at: ${formatTimestampWithRelative(status.lastSuccessAtMs, referenceMs)}\n`
    );
    process.stdout.write(
      `${indent}last_quota_at: ${formatTimestampWithRelative(status.lastQuotaAtMs, referenceMs)}\n`
    );
    process.stdout.write(
      `${indent}cooldown_until: ${formatCooldown(status.cooldownUntilMs, referenceMs)}\n`
    );
    process.stdout.write(
      `${indent}consecutive_failures: ${status.consecutiveFailures ?? 0}\n`
    );
    process.stdout.write(`${indent}last_error: ${status.lastError ?? "none"}\n`);
    process.stdout.write(`${indent}account_dir: ${inspection.accountDir}\n`);
    process.stdout.write("\n");
  }
}

export function renderAccountDetailsJson(inspections: AccountInspection[]): void {
  const referenceMs = Date.now();
  const payload = inspections.map((inspection) => ({
    ...toReportRecord(inspection, referenceMs),
    accountId: inspection.accountId ?? null,
    organizationId: inspection.tokenDetails?.organizationId ?? null,
    lastError: inspection.status?.lastError ?? null,
    accountDir: inspection.accountDir,
    authFilePath: inspection.authFilePath
  }));
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
}

export function renderDoctorJson(
  inspections: AccountInspection[],
  summary: ReturnType<typeof summarizeHealth>,
  options: HealthCheckOptions,
  invalidFiles: string[]
): void {
  const payload = {
    generatedAt: new Date().toISOString(),
    thresholds: options,
    invalidFiles,
    totals: {
      accounts: inspections.length,
      ok: summary.okCount,
      warnings: summary.warnCount,
      errors: summary.errorCount
    },
    issues: summary.issues
  };

  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
}

export function renderDoctorReport(
  inspections: AccountInspection[],
  summary: ReturnType<typeof summarizeHealth>,
  options: HealthCheckOptions,
  invalidFiles: string[]
): void {
  process.stdout.write("Account health check\n");
  process.stdout.write(
    `Thresholds: expires_within=${options.expiresWithinHours}h, max_failures=${options.maxFailures}\n`
  );
  process.stdout.write(
    `Totals: ${summary.okCount} ok, ${summary.warnCount} warnings, ${summary.errorCount} errors\n\n`
  );

  if (invalidFiles.length > 0) {
    process.stdout.write(`ERROR: Invalid account metadata in ${invalidFiles.join(", ")}.\n`);
    if (summary.issues.length === 0) return;
  }
  if (inspections.length === 0) {
    process.stdout.write("No accounts registered.\n");
    return;
  }

  if (summary.issues.length === 0) {
    process.stdout.write("All accounts look healthy.\n");
    return;
  }

  const issuesByAccount = new Map<string, typeof summary.issues>();
  for (const issue of summary.issues) {
    const list = issuesByAccount.get(issue.account) ?? [];
    list.push(issue);
    issuesByAccount.set(issue.account, list);
  }

  for (const inspection of inspections) {
    const issues = issuesByAccount.get(inspection.name);
    const marker = inspection.isDefault ? "*" : " ";

    if (!issues || issues.length === 0) {
      process.stdout.write(`${marker} ${inspection.name}: OK\n`);
      continue;
    }

    const worstSeverity = issues.some((issue) => issue.severity === "error") ? "ERROR" : "WARN";
    process.stdout.write(`${marker} ${inspection.name}: ${worstSeverity}\n`);

    for (const issue of issues) {
      process.stdout.write(`  - [${issue.severity}] ${issue.code}: ${issue.message}\n`);
    }
  }
}

export function renderAccountReportMarkdown(inspections: AccountInspection[]): void {
  const referenceMs = Date.now();
  const header = [
    "| Account | Default | Login | Token Expires | Cooldown | Last Quota | Failures |",
    "| --- | --- | --- | --- | --- | --- | --- |"
  ];

  const rows = inspections.map((inspection) => {
    const status = inspection.status ?? {};
    const login = inspection.loggedIn ? "logged-in" : "not-logged-in";
    const expires = formatExpiryShort(inspection.tokenDetails?.expiresAtMs, referenceMs);
    const cooldown = formatCooldownShort(status.cooldownUntilMs, referenceMs);
    const lastQuota = formatRelativeShort(status.lastQuotaAtMs, referenceMs);

    return `| ${inspection.name} | ${inspection.isDefault ? "yes" : "no"} | ${login} | ${expires} | ${cooldown} | ${lastQuota} | ${status.consecutiveFailures ?? 0} |`;
  });

  process.stdout.write(`# CAO Account Report\n\n`);
  process.stdout.write(`Generated: ${new Date(referenceMs).toISOString()}\n\n`);
  process.stdout.write(header.join("\n") + "\n");
  process.stdout.write(rows.join("\n") + "\n");
}

export function renderAccountReportJson(inspections: AccountInspection[]): void {
  const referenceMs = Date.now();
  const payload = inspections.map((inspection) => toReportRecord(inspection, referenceMs));
  process.stdout.write(
    JSON.stringify(
      {
        generatedAt: new Date(referenceMs).toISOString(),
        accounts: payload
      },
      null,
      2
    ) + "\n"
  );
}

export function renderAccountPretty(inspections: AccountInspection[], baseDir: string): void {
  const referenceMs = Date.now();
  const health = summarizeHealth(inspections, DEFAULT_HEALTH_OPTIONS, referenceMs);
  const width = resolvePrettyWidth();
  const title = "CAO Status";

  writeBoxTop(width, title);
  writeBoxLine(width, `Generated: ${new Date(referenceMs).toISOString()}`);
  writeBoxLine(width, `Base dir: ${truncateMiddle(baseDir, width - 14)}`);
  writeBoxLine(
    width,
    `Accounts: ${inspections.length} (ok ${health.okCount}, warn ${health.warnCount}, error ${health.errorCount})`
  );
  writeBoxDivider(width, "Accounts");

  const issuesByAccount = new Map<string, string[]>();
  for (const issue of health.issues) {
    const list = issuesByAccount.get(issue.account) ?? [];
    list.push(`[${issue.severity}] ${issue.code}`);
    issuesByAccount.set(issue.account, list);
  }

  for (const inspection of inspections) {
    const status = inspection.status ?? {};
    const marker = inspection.isDefault ? "*" : " ";
    const loginStatus = inspection.loggedIn ? "logged-in" : "not-logged-in";
    const expires = formatExpiryShort(inspection.tokenDetails?.expiresAtMs, referenceMs);
    const cooldown = formatCooldownShort(status.cooldownUntilMs, referenceMs);
    const lastQuota = formatRelativeShort(status.lastQuotaAtMs, referenceMs);
    const failures = status.consecutiveFailures ?? 0;
    const issues = issuesByAccount.get(inspection.name);
    const statusBadge = colorStatusBadge(inspection, issues);

    const name = truncateMiddle(inspection.name, width - 15);
    writeFields(width, [`${marker} ${name} ${statusBadge}`, `expires: ${expires}`,
      `cooldown: ${cooldown}`, `last_quota: ${lastQuota}`, `failures: ${failures}`]);

    if (issues && issues.length > 0) {
      writeFields(width, issues.map((issue) => `  ${issue}`));
    }

    writeFields(width, [`  login: ${loginStatus}`, `account_id: ${inspection.accountId ?? "unknown"}`]);
  }

  writeBoxBottom(width);
}

export function renderAccountCompact(inspections: AccountInspection[]): void {
  const referenceMs = Date.now();

  for (const inspection of inspections) {
    const marker = inspection.isDefault ? "*" : " ";
    const status = inspection.status ?? {};
    const loginStatus = inspection.loggedIn ? "logged-in" : "not-logged-in";
    const expires = formatExpiryShort(inspection.tokenDetails?.expiresAtMs, referenceMs);
    const lastQuota = formatRelativeShort(status.lastQuotaAtMs, referenceMs);
    const cooldown = formatCooldownShort(status.cooldownUntilMs, referenceMs);

    process.stdout.write(
      `${marker} ${inspection.name} (${loginStatus}) | expires: ${expires} | cooldown: ${cooldown} | last_quota: ${lastQuota} | failures: ${status.consecutiveFailures ?? 0}\n`
    );
  }
}

function resolvePrettyWidth(): number {
  if (!process.stdout.isTTY) {
    return 88;
  }

  const columns = process.stdout.columns ?? 88;
  return Math.min(Math.max(columns, 40), 120);
}

function stripAnsi(value: string): string {
  return value.replace(/\x1B\[[0-9;]*m/g, "");
}

function truncateMiddle(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  if (maxLength <= 5) {
    return value.slice(0, maxLength);
  }

  const head = Math.ceil((maxLength - 1) / 2);
  const tail = Math.floor((maxLength - 1) / 2);
  return `${value.slice(0, head)}…${value.slice(value.length - tail)}`;
}

function truncateTail(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  if (maxLength <= 1) {
    return value.slice(0, maxLength);
  }

  return `${value.slice(0, maxLength - 1)}…`;
}

function padLine(content: string, width: number): string {
  const visibleLength = stripAnsi(content).length;
  const maxContent = width - 4;
  const safeContent =
    visibleLength > maxContent ? truncateTail(stripAnsi(content), maxContent) : content;
  const paddedLength = stripAnsi(safeContent).length;
  const padding = Math.max(0, maxContent - paddedLength);
  return `│ ${safeContent}${" ".repeat(padding)} │`;
}

function writeBoxTop(width: number, title: string): void {
  const line = "─".repeat(width - 2);
  const label = ` ${title} `;
  const start = Math.max(0, Math.floor((line.length - label.length) / 2));
  const withLabel = line.slice(0, start) + label + line.slice(start + label.length);
  process.stdout.write(`┌${withLabel}┐\n`);
}

function writeBoxDivider(width: number, label?: string): void {
  if (!label) {
    process.stdout.write(`├${"─".repeat(width - 2)}┤\n`);
    return;
  }

  const line = "─".repeat(width - 2);
  const title = ` ${label} `;
  const start = Math.max(0, Math.floor((line.length - title.length) / 2));
  const withLabel = line.slice(0, start) + title + line.slice(start + title.length);
  process.stdout.write(`├${withLabel}┤\n`);
}

function writeBoxLine(width: number, content: string): void {
  process.stdout.write(`${padLine(content, width)}\n`);
}

function writeFields(width: number, fields: string[]): void {
  let line = "";
  for (const field of fields) {
    const next = line ? `${line} | ${field}` : field;
    if (line && stripAnsi(next).length > width - 4) {
      writeBoxLine(width, line);
      line = `  ${field.trimStart()}`;
    } else {
      line = next;
    }
  }
  if (line) writeBoxLine(width, line);
}

function writeBoxBottom(width: number): void {
  process.stdout.write(`└${"─".repeat(width - 2)}┘\n`);
}

function colorStatusBadge(inspection: AccountInspection, issues?: string[]): string {
  const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
  const severity = issues?.some((issue) => issue.includes("[error]"))
    ? "error"
    : issues?.length
      ? "warn"
      : inspection.loggedIn
        ? "ok"
        : "error";

  const text = severity === "ok" ? "OK" : severity === "warn" ? "WARN" : "ERROR";

  if (!useColor) {
    return `[${text}]`;
  }

  const color =
    severity === "ok" ? "\x1b[32m" : severity === "warn" ? "\x1b[33m" : "\x1b[31m";
  return `${color}[${text}]\x1b[0m`;
}

function formatDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));

  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }

  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) {
    const seconds = totalSeconds % 60;
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }

  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const remainingMinutes = minutes % 60;
    return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
  }

  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;
  return remainingHours > 0 ? `${days}d ${remainingHours}h` : `${days}d`;
}

export function formatTimestampWithRelative(timestampMs: number | undefined, referenceMs: number): string {
  if (timestampMs === undefined) {
    return "(unknown)";
  }

  const iso = new Date(timestampMs).toISOString();
  const diffMs = timestampMs - referenceMs;

  if (Math.abs(diffMs) < 5_000) {
    return `${iso} (now)`;
  }

  const relative =
    diffMs > 0 ? `in ${formatDuration(diffMs)}` : `${formatDuration(-diffMs)} ago`;
  return `${iso} (${relative})`;
}

function formatRelativeShort(timestampMs: number | undefined, referenceMs: number): string {
  if (timestampMs === undefined) {
    return "none";
  }

  const diffMs = timestampMs - referenceMs;
  if (diffMs <= 0) {
    return `${formatDuration(-diffMs)} ago`;
  }

  return `in ${formatDuration(diffMs)}`;
}

function formatExpiryShort(timestampMs: number | undefined, referenceMs: number): string {
  if (timestampMs === undefined) {
    return "unknown";
  }

  const diffMs = timestampMs - referenceMs;

  if (diffMs <= 0) {
    return "expired";
  }

  return `in ${formatDuration(diffMs)}`;
}

function formatCooldownShort(timestampMs: number | undefined, referenceMs: number): string {
  if (!timestampMs || timestampMs <= referenceMs) {
    return "none";
  }

  return `in ${formatDuration(timestampMs - referenceMs)}`;
}

function formatCooldown(cooldownUntilMs: number | undefined, referenceMs: number): string {
  if (!cooldownUntilMs) {
    return "none";
  }

  if (cooldownUntilMs <= referenceMs) {
    const iso = new Date(cooldownUntilMs).toISOString();
    return `${iso} (elapsed)`;
  }

  return formatTimestampWithRelative(cooldownUntilMs, referenceMs);
}
