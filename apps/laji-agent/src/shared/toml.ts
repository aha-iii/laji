// A small, real TOML 1.0 reader for `laji.plugin.toml`.
//
// Why not a package: the manifest is read by three processes (Electron main,
// the renderer's detail view, and — through `crates/laji-plugin` — the Rust
// engine). The engine already uses a real TOML crate; on the JS side this used
// to be a set of regexes, which is not a parser: `path = "a\"b"` truncated the
// value, a commented-out `[[contributions.tools]]` opened a table, and multi-line
// arrays were silently empty. A 300-line scanner is cheaper than shipping and
// auditing a dependency for a file format we only ever read.
//
// Scope: the subset an author can actually write — tables, arrays of tables,
// dotted keys, basic/literal (multi-line) strings, integers, floats, booleans,
// datetimes (returned as their source text) and inline tables. Anything
// malformed throws `TomlError` with a line number instead of degrading quietly.

export type TomlPrimitive = string | number | boolean;
export type TomlValue = TomlPrimitive | TomlValue[] | TomlTable;
export interface TomlTable {
  [key: string]: TomlValue;
}

export class TomlError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(`TOML line ${line}: ${message}`);
    this.name = "TomlError";
  }
}

interface Cursor {
  text: string;
  /** Byte offset. */
  i: number;
  line: number;
}

export function parseToml(text: string): TomlTable {
  const root: TomlTable = {};
  const cur: Cursor = { text: text.replace(/^\uFEFF/, ""), i: 0, line: 1 };
  /** Table that bare key/value pairs currently land in. */
  let table: TomlTable = root;
  /** Headers already defined: re-opening `[a]` is an error, but `[a.b]` after `[a]` is fine. */
  const defined = new Set<string>();

  for (;;) {
    skipBlank(cur);
    if (cur.i >= cur.text.length) break;

    if (cur.text[cur.i] === "[") {
      const startLine = cur.line;
      const isArray = cur.text[cur.i + 1] === "[";
      cur.i += isArray ? 2 : 1;
      const keys = parseDottedKey(cur);
      skipInlineSpace(cur);
      if (isArray) {
        if (cur.text[cur.i] !== "]" || cur.text[cur.i + 1] !== "]") {
          throw new TomlError("unterminated array-of-tables header", startLine);
        }
        cur.i += 2;
      } else {
        if (cur.text[cur.i] !== "]") throw new TomlError("unterminated table header", startLine);
        cur.i += 1;
      }
      requireLineEnd(cur);
      table = openTable(root, keys, isArray, defined, startLine);
      continue;
    }

    const startLine = cur.line;
    const keys = parseDottedKey(cur);
    skipInlineSpace(cur);
    if (cur.text[cur.i] !== "=") throw new TomlError("expected '=' after key", startLine);
    cur.i += 1;
    skipInlineSpace(cur);
    const value = parseValue(cur);
    requireLineEnd(cur);
    assign(table, keys, value, startLine);
  }

  return root;
}

function openTable(
  root: TomlTable,
  keys: string[],
  isArray: boolean,
  defined: Set<string>,
  line: number,
): TomlTable {
  const path = keys.join(".");
  if (isArray) {
    const parent = walk(root, keys.slice(0, -1), line);
    const last = keys[keys.length - 1]!;
    const existing = parent[last];
    if (existing !== undefined && !Array.isArray(existing)) {
      throw new TomlError(`"${path}" is already a table, not an array of tables`, line);
    }
    const list = Array.isArray(existing) ? existing : [];
    if (!Array.isArray(existing)) parent[last] = list;
    const fresh: TomlTable = {};
    list.push(fresh);
    return fresh;
  }
  if (defined.has(path)) throw new TomlError(`table "${path}" defined twice`, line);
  defined.add(path);
  const t = walk(root, keys, line);
  return t;
}

/** Walk/create intermediate tables for `keys`. */
function walk(root: TomlTable, keys: string[], line: number): TomlTable {
  let node = root;
  for (const key of keys) {
    const next = node[key];
    if (next === undefined) {
      const fresh: TomlTable = {};
      node[key] = fresh;
      node = fresh;
      continue;
    }
    if (Array.isArray(next)) {
      // `[[a]]` then `[a.b]`: descend into the most recent element.
      const last = next[next.length - 1];
      if (last === undefined || typeof last !== "object" || Array.isArray(last)) {
        throw new TomlError(`"${key}" is an array, not a table`, line);
      }
      node = last;
      continue;
    }
    if (typeof next === "object" && next !== null) {
      node = next;
      continue;
    }
    throw new TomlError(`"${key}" is a value, not a table`, line);
  }
  return node;
}

function assign(table: TomlTable, keys: string[], value: TomlValue, line: number): void {
  if (keys.length === 1) {
    const key = keys[0]!;
    if (table[key] !== undefined) throw new TomlError(`duplicate key "${key}"`, line);
    table[key] = value;
    return;
  }
  const target = walk(table, keys.slice(0, -1), line);
  const last = keys[keys.length - 1]!;
  if (target[last] !== undefined) throw new TomlError(`duplicate key "${keys.join(".")}"`, line);
  target[last] = value;
}

function skipBlank(c: Cursor): void {
  for (;;) {
    while (c.i < c.text.length && (c.text[c.i] === " " || c.text[c.i] === "\t" || c.text[c.i] === "\r")) {
      c.i += 1;
    }
    if (c.text[c.i] === "\n") {
      c.i += 1;
      c.line += 1;
      continue;
    }
    if (c.text[c.i] === "#") {
      while (c.i < c.text.length && c.text[c.i] !== "\n") c.i += 1;
      continue;
    }
    return;
  }
}

function skipInlineSpace(c: Cursor): void {
  while (c.i < c.text.length && (c.text[c.i] === " " || c.text[c.i] === "\t")) c.i += 1;
}

/** After a header or a key/value pair only a comment may follow on the same line. */
function requireLineEnd(c: Cursor): void {
  skipInlineSpace(c);
  if (c.text[c.i] === "#") {
    while (c.i < c.text.length && c.text[c.i] !== "\n") c.i += 1;
  }
  if (c.i < c.text.length && c.text[c.i] !== "\n") {
    throw new TomlError(`unexpected "${c.text[c.i]}" after value`, c.line);
  }
}

function parseDottedKey(c: Cursor): string[] {
  const keys: string[] = [];
  for (;;) {
    skipInlineSpace(c);
    const ch = c.text[c.i];
    if (ch === '"' || ch === "'") {
      keys.push(parseQuotedString(c));
    } else {
      const start = c.i;
      while (c.i < c.text.length && /[A-Za-z0-9_-]/.test(c.text[c.i]!)) c.i += 1;
      if (c.i === start) throw new TomlError("expected a key", c.line);
      keys.push(c.text.slice(start, c.i));
    }
    skipInlineSpace(c);
    if (c.text[c.i] !== ".") break;
    c.i += 1;
  }
  return keys;
}

function parseValue(c: Cursor): TomlValue {
  const ch = c.text[c.i];
  if (ch === '"' || ch === "'") {
    if (c.text.startsWith(c.text[c.i]!.repeat(3), c.i)) return parseMultilineString(c);
    return parseQuotedString(c);
  }
  if (ch === "[") return parseArray(c);
  if (ch === "{") return parseInlineTable(c);
  return parseScalar(c);
}

function parseQuotedString(c: Cursor): string {
  const quote = c.text[c.i]!;
  const startLine = c.line;
  c.i += 1;
  let out = "";
  while (c.i < c.text.length) {
    const ch = c.text[c.i]!;
    if (ch === quote) {
      c.i += 1;
      return out;
    }
    if (ch === "\n") throw new TomlError("newline inside a single-line string", startLine);
    if (ch === "\\" && quote === '"') {
      out += parseEscape(c);
      continue;
    }
    out += ch;
    c.i += 1;
  }
  throw new TomlError("unterminated string", startLine);
}

function parseEscape(c: Cursor): string {
  c.i += 1;
  const ch = c.text[c.i]!;
  c.i += 1;
  switch (ch) {
    case "b":
      return "\b";
    case "t":
      return "\t";
    case "n":
      return "\n";
    case "f":
      return "\f";
    case "r":
      return "\r";
    case '"':
      return '"';
    case "\\":
      return "\\";
    case "u":
      return readUnicode(c, 4);
    case "U":
      return readUnicode(c, 8);
    case "\r":
      // Line-ending backslash inside a multi-line string: trim the newline and the
      // following whitespace.
      if (c.text[c.i] === "\n") c.i += 1;
      c.line += 1;
      while (c.i < c.text.length && /[ \t\r\n]/.test(c.text[c.i]!)) {
        if (c.text[c.i] === "\n") c.line += 1;
        c.i += 1;
      }
      return "";
    case "\n":
      c.line += 1;
      while (c.i < c.text.length && /[ \t\r\n]/.test(c.text[c.i]!)) {
        if (c.text[c.i] === "\n") c.line += 1;
        c.i += 1;
      }
      return "";
    default:
      throw new TomlError(`unknown escape "\\${ch}"`, c.line);
  }
}

function readUnicode(c: Cursor, len: number): string {
  const hex = c.text.slice(c.i, c.i + len);
  if (!new RegExp(`^[0-9A-Fa-f]{${len}}$`).test(hex)) throw new TomlError("invalid unicode escape", c.line);
  c.i += len;
  return String.fromCodePoint(Number.parseInt(hex, 16));
}

function parseMultilineString(c: Cursor): string {
  const quote = c.text[c.i]!;
  const startLine = c.line;
  c.i += 3;
  // A newline immediately after the opening delimiter is trimmed.
  if (c.text[c.i] === "\r") c.i += 1;
  if (c.text[c.i] === "\n") {
    c.i += 1;
    c.line += 1;
  }
  let out = "";
  for (;;) {
    if (c.i >= c.text.length) throw new TomlError("unterminated multi-line string", startLine);
    if (c.text.startsWith(quote.repeat(3), c.i)) {
      c.i += 3;
      // Up to two extra quotes belong to the content ("""" inside a """ block).
      while (c.text[c.i] === quote) {
        out += quote;
        c.i += 1;
      }
      return out;
    }
    const ch = c.text[c.i]!;
    if (ch === "\\" && quote === '"') {
      out += parseEscape(c);
      continue;
    }
    if (ch === "\n") c.line += 1;
    out += ch;
    c.i += 1;
  }
}

function parseArray(c: Cursor): TomlValue[] {
  const startLine = c.line;
  c.i += 1;
  const out: TomlValue[] = [];
  for (;;) {
    skipBlank(c);
    if (c.i >= c.text.length) throw new TomlError("unterminated array", startLine);
    if (c.text[c.i] === "]") {
      c.i += 1;
      return out;
    }
    out.push(parseValue(c));
    skipBlank(c);
    if (c.text[c.i] === ",") {
      c.i += 1;
      continue;
    }
    skipBlank(c);
    if (c.text[c.i] === "]") {
      c.i += 1;
      return out;
    }
    throw new TomlError('expected "," or "]" in array', c.line);
  }
}

function parseInlineTable(c: Cursor): TomlTable {
  const startLine = c.line;
  c.i += 1;
  const table: TomlTable = {};
  for (;;) {
    skipBlank(c);
    if (c.i >= c.text.length) throw new TomlError("unterminated inline table", startLine);
    if (c.text[c.i] === "}") {
      c.i += 1;
      return table;
    }
    const keys = parseDottedKey(c);
    skipInlineSpace(c);
    if (c.text[c.i] !== "=") throw new TomlError("expected '=' in inline table", c.line);
    c.i += 1;
    skipInlineSpace(c);
    assign(table, keys, parseValue(c), c.line);
    skipBlank(c);
    if (c.text[c.i] === ",") {
      c.i += 1;
      continue;
    }
    if (c.text[c.i] === "}") {
      c.i += 1;
      return table;
    }
    throw new TomlError('expected "," or "}" in inline table', c.line);
  }
}

const SCALAR_END = new Set([" ", "\t", "\r", "\n", ",", "]", "}", "#"]);

function parseScalar(c: Cursor): TomlValue {
  const start = c.i;
  while (c.i < c.text.length && !SCALAR_END.has(c.text[c.i]!)) c.i += 1;
  const raw = c.text.slice(start, c.i);
  if (raw === "") throw new TomlError("missing value", c.line);
  if (raw === "true") return true;
  if (raw === "false") return false;
  // Dates and times stay verbatim: nothing in a manifest needs to compute on them.
  // (Checked before numbers so `1979-05-27` is not read as `1979 - 05 - 27`.)
  if (/^\d{4}-\d{2}-\d{2}/.test(raw) || /^\d{2}:\d{2}:\d{2}/.test(raw)) return raw;
  const digits = raw.replace(/_/g, "");
  const prefixed = /^([+-]?)0([xob])([0-9A-Fa-f]+)$/i.exec(digits);
  if (prefixed !== null) {
    const base = prefixed[2]!.toLowerCase() === "x" ? 16 : prefixed[2]!.toLowerCase() === "o" ? 8 : 2;
    const magnitude = Number.parseInt(prefixed[3]!, base);
    if (Number.isNaN(magnitude)) throw new TomlError(`invalid number "${raw}"`, c.line);
    return prefixed[1] === "-" ? -magnitude : magnitude;
  }
  if (/^[+-]?(\d|\.\d)/.test(digits)) {
    const num = Number(digits);
    if (Number.isNaN(num)) throw new TomlError(`invalid number "${raw}"`, c.line);
    return num;
  }
  throw new TomlError(`invalid value "${raw}"`, c.line);
}
