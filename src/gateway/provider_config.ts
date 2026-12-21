import { parseTOML, type AST } from "toml-eslint-parser";

function findSetting(entries: AST.TOMLTopLevelTable["body"], name: string): AST.TOMLKeyValue | undefined {
  return entries.find((item): item is AST.TOMLKeyValue => {
    if (item.type !== "TOMLKeyValue" || item.key.keys.length !== 1) return false;
    const key = item.key.keys[0]!;
    return (key.type === "TOMLBare" ? key.name : key.value) === name;
  });
}

function parse(text: string): AST.TOMLTopLevelTable["body"] {
  try {
    return parseTOML(text, { tomlVersion: "1.0" }).body[0].body;
  } catch {
    // Parser errors can contain arbitrary content from the user's configuration.
    throw new Error("Cannot safely edit config.toml. Check the TOML syntax and [model_providers.openai] table.");
  }
}

// Replace only the parsed value ranges. Re-serializing TOML would discard user comments and formatting.
export function configureProvider(original: string, baseUrl: string): string {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = original.slice(bom.length);
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const entries = parse(text);
  const model = findSetting(entries, "model_provider");
  const provider = entries.find((entry): entry is AST.TOMLTable =>
    entry.type === "TOMLTable" && entry.kind === "standard" && entry.resolvedKey.length === 2 &&
    entry.resolvedKey[0] === "model_providers" && entry.resolvedKey[1] === "openai"
  );
  const url = findSetting(provider?.body ?? [], "base_url");
  const edits: { start: number; end: number; value: string }[] = [];
  function replace(setting: AST.TOMLKeyValue, value: string): void {
    if (setting.value.type !== "TOMLValue" || setting.value.kind !== "string") {
      throw new Error("Expected a string for model_provider or base_url in config.toml.");
    }
    const [start, end] = setting.value.range;
    edits.push({ start, end, value: JSON.stringify(value) });
  }

  if (model) replace(model, "openai");
  if (url) replace(url, baseUrl);
  const additions: string[] = [];
  if (!provider) additions.push("[model_providers.openai]");
  if (!findSetting(provider?.body ?? [], "name")) additions.push('name = "OpenAI"');
  if (!url) additions.push("base_url = " + JSON.stringify(baseUrl));
  if (additions.length) {
    const lineEnd = provider ? text.indexOf("\n", provider.key.range[1]) : -1;
    const start = lineEnd === -1 ? text.length : lineEnd + 1;
    const separator = start > 0 && text[start - 1] !== "\n" ? newline : "";
    edits.push({ start, end: start, value: separator + additions.join(newline) + newline });
  }

  let updated = text;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    updated = updated.slice(0, edit.start) + edit.value + updated.slice(edit.end);
  }
  if (!model) updated = 'model_provider = "openai"' + newline + updated;
  // Reject conflicts with dotted keys, inline tables or arrays before writing anything.
  parse(updated);
  return bom + updated;
}
