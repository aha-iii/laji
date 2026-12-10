// Merge the bundled daemon `config.toml` into the user's copy, section by section.
//
// The bundled file is the dev machine's config: a packaged install should start from
// the same model parameters and web-search settings rather than an empty file. What we
// must never touch, because another owner rewrites it on every boot:
//
//   [permissions] / [security*]       – settings.json (`syncSecurityConfig`)
//   [[mcp.servers]]                   – mcp-custom.json (`McpCustomStore`)
//   [[model.profiles]]                – settings.json (`syncModelProfilesBlock`)
//   [model.routing.by_approval_mode]  – ditto (the AUTO router's profile list)
//
// The last two are skipped because `renderManagedBlock` regenerates them from
// `settings.models`; merging the bundle's copy would either be overwritten or, when the
// bundle's managed markers are missing, leave duplicate `[[model.profiles]]` names that
// the daemon rejects. Other model sections are defaults for sections the user has yet to define.
//
// No TOML parser is bundled: a section starts at a table header and ends at the next
// header, which is all the daemon's own writer produces (same approach as
// `shared/mcp-config.ts`).

/** Top-level section names the bundle may touch: model config + web-search tool keys. */
const MERGE_ROOTS: readonly string[] = ["model", "tools"];

/**
 * Sections merged only when the user's config does not define them yet.
 *
 * `[tools.web]` is here because the search provider and its API key are the user's own
 * decision: a target that already picked a provider (or pasted its own key) keeps that block
 * byte for byte, and the bundled `search_provider = "auto"` + tavily key only apply where the
 * block is missing entirely.
 */
const FILL_ONLY_KEYS: ReadonlySet<string> = new Set(["tools.web"]);

/** Sections regenerated from `settings.json` on every boot; never merged. */
const OWNED_KEYS: ReadonlySet<string> = new Set([
  "model.profiles",
  "model.routing.by_approval_mode",
]);

const MANAGED_BEGIN = "# >>> laji-model-profiles";
const MANAGED_END = "# <<< laji-model-profiles";
const MANAGED_NEEDLES: readonly string[] = ["[[model.profiles]]", "[model.routing.by_approval_mode]"];

const ARRAY_HEADER = /^\s*\[\[\s*([^[\]]+?)\s*\]\]\s*(?:#.*)?$/;
const TABLE_HEADER = /^\s*\[\s*([^[\]]+?)\s*\]\s*(?:#.*)?$/;

interface Section {
  /** `[model.routing]` / `[[model.profiles]]` — header text with delimiters, trimmed. */
  key: string;
  /** Inclusive start line index. */
  start: number;
  /** Exclusive end line index. */
  end: number;
}

export interface ConfigMergeResult {
  text: string;
  /** Section keys taken from the bundle (bundle order). */
  applied: string[];
  /** Section keys the bundle defines but another owner manages. */
  skipped: string[];
}

function headerKey(line: string): { key: string; array: boolean } | null {
  const array = ARRAY_HEADER.exec(line);
  if (array) return { key: `[[${array[1]!.trim()}]]`, array: true };
  const table = TABLE_HEADER.exec(line);
  if (table) return { key: `[${table[1]!.trim()}]`, array: false };
  return null;
}

function splitSections(lines: readonly string[]): Section[] {
  const out: Section[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!headerKey(lines[i] ?? "")) continue;
    let end = i + 1;
    while (end < lines.length && !headerKey(lines[end] ?? "")) end += 1;
    out.push({ key: headerKey(lines[i] ?? "")!.key, start: i, end });
    i = end - 1;
  }
  return out;
}

function nameOf(key: string): string {
  return key.replace(/^\[+/, "").replace(/\]+$/, "").trim();
}

/** Root segment: `model.routing.default` → `model`. */
function isMergeRoot(key: string): boolean {
  const root = nameOf(key).split(".")[0] ?? "";
  return MERGE_ROOTS.includes(root);
}

/**
 * Line range of the `# >>> laji-model-profiles` region. A bare `# <<< laji-model-profiles`
 * with no BEGIN marker is still Desktop-owned: the region then starts at the first model
 * section above it, mirroring `stripOrphanManagedFragments` in `shared/model-config-sync`.
 */
function managedLineRange(lines: readonly string[]): [number, number] | null {
  const end = lines.findIndex((l) => l.includes(MANAGED_END));
  if (end < 0) return null;
  const begin = lines.findIndex((l) => l.includes(MANAGED_BEGIN));
  if (begin >= 0 && begin < end) return [begin, end];
  for (let i = 0; i < end; i += 1) {
    if (MANAGED_NEEDLES.includes((lines[i] ?? "").trim())) return [i, end];
  }
  return null;
}

/**
 * Fill missing model sections and merge supported tool sections from the bundle.
 * Everything else — including sections only the user has — survives byte for byte.
 */
export function mergeBundledDaemonConfig(userText: string, bundledText: string): ConfigMergeResult {
  const eol = userText.includes("\r\n") ? "\r\n" : "\n";
  const userLines = userText.replace(/\r\n/g, "\n").split("\n");
  const bundledLines = bundledText.replace(/\r\n/g, "\n").split("\n");
  const userSections = splitSections(userLines);
  const userKeys = new Set(userSections.map((s) => s.key));

  const managed = managedLineRange(bundledLines);
  const inManaged = (s: Section): boolean =>
    managed !== null && s.start >= managed[0] && s.start <= managed[1];

  const replacements = new Map<string, string[]>();
  const order: string[] = [];
  const applied: string[] = [];
  const skipped: string[] = [];

  for (const section of splitSections(bundledLines)) {
    if (!isMergeRoot(section.key)) continue;
    const name = nameOf(section.key);
    if (OWNED_KEYS.has(name) || inManaged(section)) {
      skipped.push(section.key);
      continue;
    }
    const fillOnly = name === "model" || name.startsWith("model.") || FILL_ONLY_KEYS.has(name);
    if (fillOnly && userKeys.has(section.key)) {
      skipped.push(section.key);
      continue;
    }
    if (!replacements.has(section.key)) order.push(section.key);
    replacements.set(section.key, bundledLines.slice(section.start, section.end));
    applied.push(section.key);
  }

  const startAt = new Map<number, Section>();
  for (const s of userSections) startAt.set(s.start, s);

  const out: string[] = [];
  for (let i = 0; i < userLines.length; ) {
    const section = startAt.get(i);
    if (section === undefined) {
      out.push(userLines[i] ?? "");
      i += 1;
      continue;
    }
    const replacement = replacements.get(section.key);
    if (replacement !== undefined) {
      replacements.delete(section.key);
      out.push(...replacement);
    } else {
      out.push(...userLines.slice(section.start, section.end));
    }
    i = section.end;
  }

  while (out.length > 0 && (out[out.length - 1] ?? "").trim() === "") out.pop();
  for (const key of order) {
    const body = replacements.get(key);
    if (body === undefined) continue;
    if (out.length > 0) out.push("");
    out.push(...body);
    while (out.length > 0 && (out[out.length - 1] ?? "").trim() === "") out.pop();
  }

  let text = `${out.join("\n")}\n`;
  if (eol === "\r\n") text = text.replace(/\n/g, "\r\n");
  return { text, applied, skipped };
}
