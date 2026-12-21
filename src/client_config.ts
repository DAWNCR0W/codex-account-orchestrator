import { getStaticTOMLValue, parseTOML, type AST } from "toml-eslint-parser";

import { validateBaseUrl } from "./gateway/gateway_config";

const MANAGED_MARKER = "# Managed by CAO client.";

export interface ClientProviderOptions {
  name: string;
  displayName?: string;
  baseUrl: string;
  tokenFile: string;
  newline?: string;
}

export interface ClientProviderInfo {
  name: string;
  baseUrl: string;
  tokenFile?: string;
}

function parse(text: string): AST.TOMLTopLevelTable["body"] {
  try {
    return parseTOML(text, { tomlVersion: "1.0" }).body[0].body;
  } catch {
    throw new Error("Cannot safely edit Codex config.toml. Check the TOML syntax.");
  }
}

function keyName(key: AST.TOMLKey["keys"][number]): string {
  return key.type === "TOMLBare" ? key.name : key.value;
}

function keyPath(entry: AST.TOMLKeyValue): string[] {
  return entry.key.keys.map(keyName);
}

function providerTables(entries: AST.TOMLTopLevelTable["body"], name: string): AST.TOMLTable[] {
  return entries.filter((entry): entry is AST.TOMLTable =>
    entry.type === "TOMLTable" && entry.kind === "standard" &&
    entry.resolvedKey.length >= 2 && entry.resolvedKey[0] === "model_providers" &&
    entry.resolvedKey[1] === name &&
    (entry.resolvedKey.length === 2 ||
      (entry.resolvedKey.length === 3 && entry.resolvedKey[2] === "auth"))
  );
}

function assertNoConflicts(entries: AST.TOMLTopLevelTable["body"], name: string): void {
  for (const entry of entries) {
    if (entry.type !== "TOMLKeyValue") continue;
    const path = keyPath(entry);
    if (path[0] === "model_providers" && (path.length === 1 || path[1] === name)) {
      throw new Error("Cannot safely edit an inline or dotted model_providers definition.");
    }
  }
}

function assertManaged(tables: AST.TOMLTable[], original: string): void {
  if (tables.length === 0) return;
  const roots = tables.filter((table) => table.resolvedKey.length === 2);
  const managedTables = roots.length > 0 ? roots : tables;
  const managed = managedTables.every((table) => {
    const [start, end] = table.range;
    return original.slice(start, end).includes(MANAGED_MARKER);
  });
  if (!managed) {
    throw new Error("Refusing to overwrite an unmanaged model provider: " + tables[0]!.resolvedKey.join("."));
  }
}

interface ProviderGroup {
  start: number;
  end: number;
}

function providerGroups(entries: AST.TOMLTopLevelTable["body"], text: string, name: string): ProviderGroup[] {
  const tables = providerTables(entries, name).sort((a, b) => a.range[0] - b.range[0]);
  const groups: ProviderGroup[] = [];
  for (const table of tables) {
    const previous = groups[groups.length - 1];
    if (previous && /^\s*$/.test(text.slice(previous.end, table.range[0]))) {
      previous.end = table.range[1];
    } else {
      groups.push({ start: table.range[0], end: table.range[1] });
    }
  }
  for (const group of groups) {
    if (text[group.end] === "\r" && text[group.end + 1] === "\n") group.end += 2;
    else if (text[group.end] === "\n") group.end += 1;
  }
  return groups;
}

function block(options: ClientProviderOptions): string {
  const name = JSON.stringify(options.name);
  const newline = options.newline ?? "\n";
  return [
    `[model_providers.${name}]`,
    MANAGED_MARKER,
    `name = ${JSON.stringify(options.displayName ?? `CAO (${options.name})`)}`,
    `base_url = ${JSON.stringify(validateBaseUrl(options.baseUrl))}`,
    'wire_api = "responses"',
    "supports_websockets = false",
    "request_max_retries = 0",
    "stream_max_retries = 0",
    "",
    `[model_providers.${name}.auth]`,
    'command = "/bin/cat"',
    `args = [${JSON.stringify(options.tokenFile)}]`,
    "refresh_interval_ms = 30000",
    "timeout_ms = 8000",
    ""
  ].join(newline);
}

export function configureClientProvider(original: string, options: ClientProviderOptions): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(options.name)) throw new Error("Invalid client provider name.");
  if (options.name.toLowerCase() === "openai") throw new Error("The built-in OpenAI provider is reserved.");
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = original.slice(bom.length);
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const entries = parse(text);
  assertNoConflicts(entries, options.name);
  const tables = providerTables(entries, options.name);
  assertManaged(tables, text);
  const groups = providerGroups(entries, text, options.name);
  const replacement = block({ ...options, newline });
  const edits: { start: number; end: number; value: string }[] = [];
  if (groups.length > 0) {
    for (const [index, group] of groups.entries()) {
      edits.push({ start: group.start, end: group.end, value: index === 0 ? replacement : "" });
    }
  } else {
    const separator = text.length === 0 || text.endsWith(newline) ? "" : newline;
    edits.push({ start: text.length, end: text.length, value: separator + replacement });
  }
  let updated = text;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    updated = updated.slice(0, edit.start) + edit.value + updated.slice(edit.end);
  }
  parse(updated);
  return bom + updated;
}

export function removeClientProvider(original: string, name: string): string {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = original.slice(bom.length);
  const entries = parse(text);
  assertNoConflicts(entries, name);
  const tables = providerTables(entries, name);
  assertManaged(tables, text);
  const groups = providerGroups(entries, text, name);
  let updated = text;
  for (const group of groups.sort((a, b) => b.start - a.start)) {
    updated = updated.slice(0, group.start) + updated.slice(group.end);
  }
  parse(updated);
  return bom + updated;
}

export function clientProfileContents(name: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    throw new Error("Invalid client provider name.");
  }
  return `model_provider = ${JSON.stringify(name)}\n`;
}

function settingValue(table: AST.TOMLTable, name: string): unknown {
  const setting = table.body.find((entry): entry is AST.TOMLKeyValue =>
    entry.type === "TOMLKeyValue" && entry.key.keys.length === 1 && keyName(entry.key.keys[0]!) === name
  );
  return setting ? getStaticTOMLValue(setting.value) : undefined;
}

export function listClientProviders(original: string): ClientProviderInfo[] {
  const text = original.startsWith("\uFEFF") ? original.slice(1) : original;
  const entries = parse(text);
  const tables = entries.filter((entry): entry is AST.TOMLTable =>
    entry.type === "TOMLTable" && entry.kind === "standard" && entry.resolvedKey[0] === "model_providers"
  );
  const result: ClientProviderInfo[] = [];
  for (const table of tables) {
    // Only roots are providers. Their credential references live in separate auth tables.
    if (table.resolvedKey.length !== 2) continue;
    const [start, end] = table.range;
    if (!text.slice(start, end).includes(MANAGED_MARKER)) continue;
    const baseUrl = settingValue(table, "base_url");
    if (typeof baseUrl !== "string") continue;
    const auth = tables.find((candidate) =>
      candidate.resolvedKey.length === 3 && candidate.resolvedKey[0] === "model_providers" &&
      candidate.resolvedKey[1] === table.resolvedKey[1] && candidate.resolvedKey[2] === "auth"
    );
    const args = auth ? settingValue(auth, "args") : undefined;
    const tokenFile = Array.isArray(args) && typeof args[0] === "string" ? args[0] : undefined;
    result.push({ name: String(table.resolvedKey[1]), baseUrl, ...(tokenFile ? { tokenFile } : {}) });
  }
  return result;
}

export function getClientProvider(original: string, name: string): ClientProviderInfo | undefined {
  return listClientProviders(original).find((provider) => provider.name === name);
}
