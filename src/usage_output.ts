import type { UsageRow, UsageWindow } from "./usage";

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
