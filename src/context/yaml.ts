import { HarnessError } from "../errors.ts";

/**
 * A small YAML subset, because the alternative is a dependency.
 *
 * Supported: nested maps by indentation, `- ` sequences (of scalars and of
 * maps), plain/quoted scalars, inline `[a, b]` arrays, `|` and `>` block
 * scalars, `#` comments.
 *
 * Not supported, and refused with a line number rather than guessed at:
 * anchors, aliases, tags, flow maps `{…}`, multi-document files, and block
 * scalars as sequence items. A prompt file that silently parsed differently on
 * two machines would change the cache hash, which is the one thing this package
 * cannot afford to be fuzzy about.
 */

export class YamlError extends HarnessError {
  constructor(message: string, file: string, line: number) {
    super("app_context_invalid", `${file}:${line}: ${message}`, { file, line });
    this.name = "YamlError";
  }
}

interface Tok {
  indent: number;
  text: string;
  /** 1-based line number in the source, for errors. */
  line: number;
  /** Index into the raw line array, for block scalars. */
  srcIdx: number;
}

const KEY_COLON = /:(?: |$)/;

export function parseYaml(source: string, file = "<yaml>"): Record<string, unknown> {
  const raw = source.replace(/\r\n?/g, "\n").split("\n");
  const toks = tokenize(raw, file);
  if (toks.length === 0) return {};
  const first = toks[0] as Tok;
  if (first.text.startsWith("-")) throw new YamlError("document root must be a mapping", file, first.line);
  const [value, next] = parseNode(toks, 0, first.indent, raw, file);
  if (next < toks.length) {
    const leftover = toks[next] as Tok;
    throw new YamlError(`unexpected content (indentation ${leftover.indent})`, file, leftover.line);
  }
  if (value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new YamlError("document root must be a mapping", file, first.line);
  }
  return value as Record<string, unknown>;
}

function tokenize(raw: string[], file: string): Tok[] {
  const toks: Tok[] = [];
  for (let idx = 0; idx < raw.length; idx += 1) {
    const line = raw[idx] as string;
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const indentMatch = /^[ \t]*/.exec(line) as RegExpExecArray;
    const lead = indentMatch[0];
    if (lead.includes("\t")) throw new YamlError("tab in indentation", file, idx + 1);
    const body = stripComment(line.slice(lead.length)).trimEnd();
    if (body === "") continue;

    if (body.startsWith("-") && (body === "-" || body.startsWith("- "))) {
      toks.push({ indent: lead.length, text: "-", line: idx + 1, srcIdx: idx });
      const rest = body.slice(1).trimStart();
      if (rest !== "") {
        if (rest === "|" || rest === ">") {
          throw new YamlError("block scalar as a sequence item is not supported", file, idx + 1);
        }
        toks.push({ indent: lead.length + 2, text: rest, line: idx + 1, srcIdx: idx });
      }
      continue;
    }
    toks.push({ indent: lead.length, text: body, line: idx + 1, srcIdx: idx });
  }
  return toks;
}

function stripComment(text: string): string {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (quote !== null) {
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = null;
      } else if (ch === "\\" && quote === '"') {
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(text[i - 1] as string))) return text.slice(0, i);
  }
  return text;
}

function parseNode(
  toks: Tok[],
  i: number,
  indent: number,
  raw: string[],
  file: string,
): [unknown, number] {
  const tok = toks[i] as Tok;
  if (tok.text === "-") return parseSeq(toks, i, indent, raw, file);
  if (KEY_COLON.test(tok.text)) return parseMap(toks, i, indent, raw, file);
  return [parseScalar(tok.text, file, tok.line), i + 1];
}

function parseSeq(
  toks: Tok[],
  i: number,
  indent: number,
  raw: string[],
  file: string,
): [unknown[], number] {
  const out: unknown[] = [];
  while (i < toks.length) {
    const tok = toks[i] as Tok;
    if (tok.indent !== indent || tok.text !== "-") break;
    const next = toks[i + 1];
    if (next !== undefined && next.indent === indent + 2) {
      const [value, after] = parseNode(toks, i + 1, next.indent, raw, file);
      out.push(value);
      i = after;
    } else {
      out.push(null);
      i += 1;
    }
  }
  return [out, i];
}

function parseMap(
  toks: Tok[],
  i: number,
  indent: number,
  raw: string[],
  file: string,
): [Record<string, unknown>, number] {
  const out: Record<string, unknown> = {};
  while (i < toks.length) {
    const tok = toks[i] as Tok;
    if (tok.indent !== indent) break;
    if (tok.text === "-") break;

    const split = splitKey(tok.text, file, tok.line);
    const key = split.key;
    const inline = split.value;
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      throw new YamlError(`duplicate key '${key}'`, file, tok.line);
    }

    if (inline === "|" || inline === ">") {
      const [text, after] = readBlockScalar(tok, toks, i + 1, raw, file, inline === ">");
      out[key] = text;
      i = after;
      continue;
    }
    if (inline !== "") {
      out[key] = parseScalar(inline, file, tok.line);
      i += 1;
      continue;
    }
    const next = toks[i + 1];
    if (next !== undefined && next.indent > indent) {
      const [value, after] = parseNode(toks, i + 1, next.indent, raw, file);
      out[key] = value;
      i = after;
    } else {
      out[key] = null;
      i += 1;
    }
  }
  return [out, i];
}

function splitKey(text: string, file: string, line: number): { key: string; value: string } {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ":" && (i + 1 === text.length || text[i + 1] === " ")) {
      const key = unquote(text.slice(0, i).trim(), file, line);
      return { key, value: text.slice(i + 1).trim() };
    }
  }
  throw new YamlError(`expected 'key: value', got '${text}'`, file, line);
}

function readBlockScalar(
  keyTok: Tok,
  toks: Tok[],
  from: number,
  raw: string[],
  file: string,
  folded: boolean,
): [string, number] {
  void keyTok;
  const startIdx = toks[from]?.srcIdx ?? raw.length;
  const collected: string[] = [];
  let contentIndent: number | null = null;
  let idx = startIdx;
  for (; idx < raw.length; idx += 1) {
    const line = raw[idx] as string;
    const trimmed = line.trim();
    const indentLen = line.length - line.trimStart().length;
    if (trimmed === "") {
      collected.push("");
      continue;
    }
    if (contentIndent === null) {
      if (indentLen <= 0) break;
      contentIndent = indentLen;
    }
    if (indentLen < contentIndent) break;
    collected.push(line.slice(contentIndent));
  }
  while (collected.length > 0 && collected[collected.length - 1] === "") collected.pop();

  const text = folded ? foldLines(collected) : collected.join("\n");

  // Advance past every token supplied by the lines we consumed.
  let next = from;
  while (next < toks.length && (toks[next] as Tok).srcIdx < idx) next += 1;
  void file;
  return [text, next];
}

function foldLines(lines: string[]): string {
  const out: string[] = [];
  for (const line of lines) {
    if (line === "") {
      out.push("\n");
      continue;
    }
    if (out.length > 0 && !out[out.length - 1]?.endsWith("\n")) out.push(" ");
    out.push(line);
  }
  return out.join("").replace(/\n /g, "\n");
}

function unquote(text: string, file: string, line: number): string {
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      return JSON.parse(text) as string;
    } catch {
      throw new YamlError(`invalid double-quoted string ${text}`, file, line);
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return text;
}

export function parseScalar(text: string, file = "<yaml>", line = 0): unknown {
  const t = text.trim();
  if (t === "") return null;
  if (t.startsWith("[") || t.startsWith("{")) return parseFlow(t, file, line);
  return parseLeaf(t, file, line);
}

function parseLeaf(t: string, file: string, line: number): unknown {
  if (t.startsWith("&") || t.startsWith("*")) throw new YamlError("anchors and aliases are not supported", file, line);
  if (t.startsWith("!")) throw new YamlError("tags are not supported", file, line);
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return unquote(t, file, line);
  }
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null" || t === "~") return null;
  if (/^-?\d+$/.test(t)) return Number.parseInt(t, 10);
  if (/^-?\d*\.\d+$/.test(t)) return Number.parseFloat(t);
  return t;
}

/** `{a: 1, b: [x, y]}` and `[a, {b: 2}]`, arbitrarily nested. Needed because a
 *  JSON Schema written in YAML is almost always inline flow style. */
function parseFlow(t: string, file: string, line: number): unknown {
  if (t.startsWith("[")) {
    if (!t.endsWith("]")) throw new YamlError(`unterminated inline array ${t}`, file, line);
    const inner = t.slice(1, -1).trim();
    if (inner === "") return [];
    return splitTopLevel(inner, file, line).map((part) => parseScalar(part, file, line));
  }
  if (t.startsWith("{")) {
    if (!t.endsWith("}")) throw new YamlError(`unterminated inline mapping ${t}`, file, line);
    const inner = t.slice(1, -1).trim();
    const out: Record<string, unknown> = {};
    if (inner === "") return out;
    for (const part of splitTopLevel(inner, file, line)) {
      const colon = topLevelColon(part, file, line);
      if (colon < 0) throw new YamlError(`expected 'key: value' in flow mapping, got '${part}'`, file, line);
      const key = unquote(part.slice(0, colon).trim(), file, line);
      if (Object.prototype.hasOwnProperty.call(out, key)) {
        throw new YamlError(`duplicate key '${key}' in flow mapping`, file, line);
      }
      out[key] = parseScalar(part.slice(colon + 1).trim(), file, line);
    }
    return out;
  }
  throw new YamlError(`unexpected flow value '${t}'`, file, line);
}

function topLevelColon(text: string, file: string, line: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") depth -= 1;
    else if (ch === ":" && depth === 0) return i;
  }
  if (quote !== null) throw new YamlError("unterminated quoted string", file, line);
  return -1;
}

function splitTopLevel(inner: string, file: string, line: number): string[] {
  const parts: string[] = [];
  let quote: string | null = null;
  let depth = 0;
  let current = "";
  for (const ch of inner) {
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "{" || ch === "[") depth += 1;
    else if (ch === "}" || ch === "]") depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote !== null) throw new YamlError("unterminated quoted string in flow collection", file, line);
  if (depth !== 0) throw new YamlError("unbalanced brackets in flow collection", file, line);
  parts.push(current.trim());
  return parts;
}

const FRONTMATTER = /^\uFEFF?---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/;

export function splitFrontmatter(source: string, file = "<md>"): { data: Record<string, unknown>; body: string } {
  const normalized = source.replace(/\r\n?/g, "\n");
  const match = FRONTMATTER.exec(normalized);
  if (match === null) return { data: {}, body: normalized };
  const data = parseYaml(match[1] as string, file);
  return { data, body: normalized.slice(match[0].length) };
}
