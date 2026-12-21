import { isRecord } from "./local_files";
import type { UsageRow, UsageSample, UsageWindow } from "./usage";

function duration(window: UsageWindow): string {
  const mins = window.windowDurationMins;
  if (!mins) return window.kind;
  if (mins % 1440 === 0) return String(mins / 1440) + "d";
  if (mins % 60 === 0) return String(mins / 60) + "h";
  return String(mins) + "m";
}

export function usageDashboard(rows: UsageRow[]): string {
  if (!rows.length) return "No accounts registered.\n";
  const table: string[][] = [["Account", "Window", "Used", "Usage", "Resets (UTC)"]];
  for (const row of rows) {
    const name = (row.isDefault ? "* " : "  ") + row.name;
    if (row.status !== "ok") {
      table.push([name, "-", "-", "-", row.status]);
      continue;
    }
    for (const [index, window] of row.windows.entries()) {
      const percent = window.usedPercent;
      const blocks = Math.floor(percent / 10);
      const bar = "#".repeat(blocks) + "-".repeat(10 - blocks);
      const reset = window.resetsAt
        ? new Date(window.resetsAt * 1000).toISOString().replace("T", " ").slice(0, 19)
        : "unknown";
      table.push([index === 0 ? name : "", duration(window), percent + "%", bar, reset]);
    }
  }
  const widths = table[0]!.map((_, i) => table.reduce((n, row) => Math.max(n, row[i]!.length), 0));
  const text = table
    .map((row) =>
      row
        .map((s, i) => (i === 2 ? s.padStart(widths[i]!) : s.padEnd(widths[i]!)))
        .join("  ")
        .trimEnd()
    )
    .join("\n");
  return text + "\n" + (rows.some((row) => row.isDefault) ? "* Default account\n" : "");
}

export const DEFAULT_STALE_AFTER_MS = 5 * 60 * 1000;

export interface SavedUsageAccount {
  name: string;
  usage?: UsageSample;
}

export interface SavedUsageObservation {
  account: string;
  usedPercent: number | null;
  remainingPercent: number | null;
  observedAtMs: number | null;
  resetsAt: number | null;
  windowDurationMins: number | null;
  state: "current" | "stale" | "expired" | "unknown_reset" | "missing";
  expired: boolean;
}

export interface SavedUsageWindowReport {
  kind: UsageWindow["kind"];
  validSamples: number;
  differencePp: number | null;
  observations: SavedUsageObservation[];
}

export interface SavedUsageReport {
  lastSuccessfulObservationMs: number | null;
  windows: SavedUsageWindowReport[];
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function formatNumber(value: number): string {
  return String(round2(value));
}

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 &&
    Number.isFinite(new Date(value).getTime());
}

function validReset(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 &&
    Number.isFinite(new Date(value * 1000).getTime());
}

function validDuration(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function findWindow(sample: UsageSample | undefined, kind: UsageWindow["kind"]): UsageWindow | undefined {
  if (!sample || !Array.isArray(sample.windows)) return undefined;
  return sample.windows.find((entry): entry is UsageWindow =>
    isRecord(entry) && entry.kind === kind && typeof entry.usedPercent === "number" &&
    Number.isFinite(entry.usedPercent) && entry.usedPercent >= 0 && entry.usedPercent <= 100
  );
}

function observationFor(
  account: SavedUsageAccount,
  kind: UsageWindow["kind"],
  nowMs: number,
  staleAfterMs: number
): SavedUsageObservation {
  const missing: SavedUsageObservation = {
    account: account.name,
    usedPercent: null,
    remainingPercent: null,
    observedAtMs: null,
    resetsAt: null,
    windowDurationMins: null,
    state: "missing",
    expired: false
  };
  if (!account.usage || !validTimestamp(account.usage.observedAtMs)) return missing;
  const window = findWindow(account.usage, kind);
  if (!window) return missing;

  const observedAtMs = account.usage.observedAtMs;
  const resetsAt = validReset(window.resetsAt) ? window.resetsAt : null;
  const stale = nowMs - observedAtMs > staleAfterMs;
  const expired = resetsAt !== null && resetsAt * 1000 <= nowMs;
  const current = !stale && !expired && resetsAt !== null;
  return {
    account: account.name,
    usedPercent: window.usedPercent,
    remainingPercent: current ? round2(100 - window.usedPercent) : null,
    observedAtMs,
    resetsAt,
    windowDurationMins: validDuration(window.windowDurationMins),
    state: stale ? "stale" : expired ? "expired" : resetsAt === null ? "unknown_reset" : "current",
    expired
  };
}

export function buildSavedUsageReport(
  accounts: SavedUsageAccount[],
  nowMs = Date.now(),
  staleAfterMs = DEFAULT_STALE_AFTER_MS
): SavedUsageReport {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const staleAfter = Number.isFinite(staleAfterMs) && staleAfterMs >= 0 ? staleAfterMs : DEFAULT_STALE_AFTER_MS;
  const windows = (["primary", "secondary"] as const).map((kind) => {
    const observations = accounts.map((account) => observationFor(account, kind, now, staleAfter));
    const current = observations.filter((observation) => observation.state === "current" &&
      observation.usedPercent !== null);
    const percentages = current.map((observation) => observation.usedPercent!);
    const differencePp = percentages.length >= 2
      ? round2(Math.max(...percentages) - Math.min(...percentages))
      : null;
    return { kind, validSamples: current.length, differencePp, observations };
  });
  const successful = windows.flatMap((window) => window.observations)
    .filter((observation) => observation.usedPercent !== null && observation.observedAtMs !== null)
    .map((observation) => observation.observedAtMs!);
  return {
    lastSuccessfulObservationMs: successful.length > 0 ? Math.max(...successful) : null,
    windows
  };
}

function timestamp(value: number | null): string {
  return value === null ? "N/A" : new Date(value).toISOString();
}

function resetTimestamp(value: number | null): string {
  return value === null ? "N/A" : new Date(value * 1000).toISOString();
}

function stateLabel(observation: SavedUsageObservation): string {
  return observation.state === "stale" && observation.expired ? "stale,expired" : observation.state;
}

export function renderSavedUsageReport(report: SavedUsageReport): string {
  const lines = [
    "Saved usage observations (saved data; not a live lookup):",
    `  Last saved successful observation: ${timestamp(report.lastSuccessfulObservationMs)}`
  ];
  for (const window of report.windows) {
    const label = window.kind === "primary" ? "Short window (primary)" : "Weekly window (secondary)";
    const difference = window.differencePp === null ? "N/A" : `${formatNumber(window.differencePp)} pp`;
    lines.push(`  ${label}: valid samples: ${window.validSamples} | difference: ${difference}`);
    for (const observation of window.observations) {
      const used = observation.usedPercent === null ? "N/A" : `${formatNumber(observation.usedPercent)}%`;
      const remaining = observation.remainingPercent === null ? "N/A" : `${formatNumber(observation.remainingPercent)}%`;
      lines.push(
        `    ${observation.account}: used=${used} | saved_remaining=${remaining} | saved_observed_at=${timestamp(observation.observedAtMs)} | saved_reset_at=${resetTimestamp(observation.resetsAt)} | window_minutes=${observation.windowDurationMins ?? "N/A"} | state=${stateLabel(observation)}`
      );
    }
  }
  return lines.join("\n") + "\n";
}
