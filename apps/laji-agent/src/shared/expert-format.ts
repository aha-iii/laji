// Expert persona pack: JSON metadata + persona.md (installed runtime uses compiled *.md).
// Team packs (`kind: "team"`) add a lead + member roster + SOP routes; members are installed
// as hidden expert files so `builtin:subagent(agent: <member-id>)` can resolve them.

/**
 * Author attribution. Purely presentational — the hub shows it on the detail sheet so a
 * shared pack keeps a name attached to it. Never written to the compiled front matter
 * except through the `display:` blob.
 */
export interface ExpertAuthor {
  name: string;
  email?: string;
  url?: string;
}

/**
 * A metadata string that may carry per-locale overrides.
 *
 * Authors write either `"财经"` or `{"zh": "财经", "en": "Finance"}`; the parser normalizes
 * both into `{ base, i18n }` so callers never branch on the input shape. `base` is what the
 * compiled front matter and the default-locale UI use; `i18n` (which keeps `base`'s locale
 * too, so `pickLocalized` stays a simple lookup) drives the other locales.
 */
export interface LocalizedText {
  base: string;
  i18n?: Record<string, string>;
}

/** Roster entry for a team pack. */
export interface TeamMemberMeta {
  id: string;
  /** Display name (e.g. 崔的紧). */
  name: string;
  /** Role title (e.g. 交付总监). */
  profession: string;
  /** Localized display names keyed by locale; base `name` stays canonical. */
  name_i18n?: Record<string, string>;
  /** Localized role titles keyed by locale; base `profession` stays canonical. */
  profession_i18n?: Record<string, string>;
  /** `lead` marks the orchestrator; defaults to `member`. */
  role?: "lead" | "member";
  /** Optional per-member tool allowlist (short or `builtin:*` names). */
  tools?: string[];
  /** Optional capability preset override. */
  preset?: string;
  /** Optional pack-relative avatar path (e.g. `avatars/lead.svg`). */
  avatar?: string;
}

/** What the lead does when a gate rejects a step. */
export type GateOnFail = "retry" | "escalate" | "abort";

export const GATE_ON_FAIL_MODES: readonly GateOnFail[] = ["retry", "escalate", "abort"];

export const GATE_DEFAULT_ON_FAIL: GateOnFail = "retry";
export const GATE_DEFAULT_MAX_ROUNDS = 2;

/**
 * Quality gate on a SOP route step. Machine-checkable acceptance criteria the lead must
 * verify before the route advances; the compiled playbook spells out `onFail` / `maxRounds`
 * so the model can actually act on a rejection instead of silently continuing.
 */
export interface TeamGateMeta {
  /** Member whose output this gate inspects; omitted = whole-route check. Must appear in `flow`. */
  after?: string;
  /** Acceptance criteria (≥1); the lead checks them one by one. */
  require: string[];
  /** Rejection policy; defaults to `retry`. */
  onFail?: GateOnFail;
  /** Retry ceiling for `onFail: "retry"`, 1..5; defaults to 2. */
  maxRounds?: number;
}

/** SOP route: describes when a workflow applies and who runs in what order. */
export interface TeamRouteMeta {
  id: string;
  /** Natural-language trigger shown in the detail sheet. */
  when: string;
  /** Member ids in execution order. */
  flow: string[];
  /** Optional quality gates applied along the flow. */
  gates?: TeamGateMeta[];
}

export type ExpertKind = "expert" | "team";

export interface ExpertMetadata {
  id: string;
  name: string;
  description: string;
  version?: string;
  files: { persona: string };
  /** `team` marks a multi-role pack; omitted = single persona expert. */
  kind?: ExpertKind;
  /** Team lead member id (required when kind = team). */
  lead?: string;
  /** Team roster (required when kind = team). */
  members?: TeamMemberMeta[];
  /** Team SOP routes (at least one when kind = team). */
  routes?: TeamRouteMeta[];
  /** Optional popularity counter for hub cards. */
  usageCount?: number;
  /** Optional sample prompts for hub cards; each entry may carry locale overrides. */
  prompts?: LocalizedText[];
  /** Optional "start with this" prompt shown on the detail sheet. May carry locale overrides. */
  defaultPrompt?: string;
  /** Localized `defaultPrompt` variants keyed by locale. */
  defaultPrompt_i18n?: Record<string, string>;
  /** Capability preset name from config [[capabilities.presets]] */
  preset?: string;
  /** Model profile name from [[model.profiles]] */
  model?: string;
  /** Builtin/MCP tool allowlist (intersected with run mode); omit = no extra narrow. */
  tools?: string[];
  /** MCP connector names; omit = inherit session; [] = no MCP on expert runs. */
  mcp_servers?: string[];
  /** Skill ids for catalog filter; omit = inherit; [] = no skills catalog. */
  skills?: string[];
  /** Hub detail tags (e.g. domain keywords); each entry may carry locale overrides. */
  tags?: LocalizedText[];
  /** Top-level hub grouping: 开发 / 财经 / 日常工作 / 产品设计 / 游戏。 */
  domain?: string;
  /** Localized `domain` labels keyed by locale, so an English UI shows "Development" not "开发". */
  domain_i18n?: Record<string, string>;
  /** Author attribution shown on the detail sheet. */
  author?: ExpertAuthor;
  /**
   * Job title of a single-role expert (e.g. 高级后端工程师). Team packs instead carry a
   * per-member `profession`; on a team the lead's own title is used.
   */
  profession?: string;
  /** Localized `profession` variants keyed by locale. */
  profession_i18n?: Record<string, string>;
  /** Optional pack-relative avatar path (e.g. `avatars/lead.svg`). Installed copies live under `expert-avatars/`. */
  avatar?: string;
  /** Optional localized display names, keyed by locale (`zh` / `zh-CN` / `en`). Base `name` stays canonical. */
  name_i18n?: Record<string, string>;
  /** Optional localized descriptions, keyed by locale. Base `description` stays canonical. */
  description_i18n?: Record<string, string>;
  /**
   * Injected into the compiled persona when the pack ships an `assets/` folder: tells the
   * expert what those reference files are for. The file list itself is generated, never authored.
   */
  assetsNote?: string;
  /**
   * Injected into the compiled persona when the pack ships a `bin/` folder: tells the expert
   * what the bundled scripts do and when running them is warranted. The file list and the
   * absolute paths are generated at install time, never authored.
   */
  binNote?: string;
  /** Localized `binNote` variants keyed by locale. Base `binNote` stays canonical. */
  binNote_i18n?: Record<string, string>;
  /** 主 Agent catalog：何时委派该专家（至少一条，安装校验必填）。 */
  when: string[];
  /** 主 Agent catalog：何时不要委派（至少一条，安装校验必填）。 */
  not_when: string[];
}

/**
 * Hub-only presentation fields, round-tripped through a single `display:` front-matter line.
 *
 * The daemon reads a fixed whitelist of keys (`id`/`name`/`description`/`when`/`not_when`/…)
 * and ignores everything else — but `listInstalled` rebuilds the hub cards from the installed
 * `.md` files, not from `metadata.json`. So every display field has to survive the install
 * round-trip. One JSON line does that without inventing a dozen bespoke YAML keys, and it is
 * the only way to carry `tags`/`prompts` entries that themselves have per-locale variants.
 */
export interface ExpertDisplay {
  profession?: string;
  profession_i18n?: Record<string, string>;
  author?: ExpertAuthor;
  tags?: LocalizedText[];
  prompts?: LocalizedText[];
  defaultPrompt?: string;
  defaultPrompt_i18n?: Record<string, string>;
  domain_i18n?: Record<string, string>;
  /** Pack-level note on what the bundled scripts do — shown on the installed detail sheet. */
  binNote?: string;
  /** Localized `binNote` variants keyed by locale. */
  binNote_i18n?: Record<string, string>;
}

/** The `display:` payload as compiled; empty when the pack declares nothing hub-only. */
export function buildExpertDisplay(meta: ExpertMetadata): ExpertDisplay | undefined {
  const display: ExpertDisplay = {};
  if (meta.profession) display.profession = meta.profession;
  if (meta.profession_i18n) display.profession_i18n = meta.profession_i18n;
  if (meta.author) display.author = meta.author;
  if (meta.tags && meta.tags.length > 0) display.tags = meta.tags;
  if (meta.prompts && meta.prompts.length > 0) display.prompts = meta.prompts;
  if (meta.defaultPrompt) display.defaultPrompt = meta.defaultPrompt;
  if (meta.defaultPrompt_i18n) display.defaultPrompt_i18n = meta.defaultPrompt_i18n;
  if (meta.domain_i18n) display.domain_i18n = meta.domain_i18n;
  if (meta.binNote) display.binNote = meta.binNote;
  if (meta.binNote_i18n) display.binNote_i18n = meta.binNote_i18n;
  return Object.keys(display).length > 0 ? display : undefined;
}

/** Compiled front matter stored in ~/.laji/experts/*.md for agentd. */
export interface ExpertFront {
  id: string;
  name: string;
  description: string;
  preset?: string;
  model?: string;
  tools?: string[];
  mcp_servers?: string[];
  skills?: string[];
  when?: string[];
  not_when?: string[];
  /** `team` on the team's own compiled file. */
  kind?: ExpertKind;
  /** Owning team id — set on member files so the hub can hide them. */
  team?: string;
  /** Top-level hub grouping preserved across the metadata → front-matter round-trip. */
  domain?: string;
  /** Installed avatar file name under `<lajiRoot>/expert-avatars/`. */
  avatar?: string;
  /** Localized names round-tripped as `name_<locale>:` lines. */
  name_i18n?: Record<string, string>;
  /** Localized descriptions round-tripped as `description_<locale>:` lines. */
  description_i18n?: Record<string, string>;
  /** Hub-only presentation fields, round-tripped as one `display:` JSON line. */
  display?: ExpertDisplay;
}

const ID_RE = /^[a-z][a-z0-9-]*$/;
const MEMBER_ID_RE = /^[a-z][a-z0-9-]*$/;
export const EXPERT_METADATA_FILE = "metadata.json";

/** Front-matter line written on member files; consumed by the hub filter. */
export const TEAM_OWNER_KEY = "team";

export function splitFrontMatter(raw: string): { front: string; body: string } {
  const trimmed = raw.trimStart().replace(/^\uFEFF/, "");
  if (!trimmed.startsWith("---")) return { front: "", body: trimmed };
  const rest = trimmed.slice(3).replace(/^\r?\n/, "");
  const end = rest.indexOf("\n---");
  if (end < 0) return { front: "", body: trimmed };
  return { front: rest.slice(0, end), body: rest.slice(end + 4).replace(/^\r?\n/, "") };
}

function parseYamlLine(front: string, key: string): string | undefined {
  const m = front.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  const v = m?.[1]?.trim();
  return v && v.length > 0 ? v : undefined;
}

function parseYamlList(front: string, key: string): string[] {
  const opt = parseYamlOptionalList(front, key);
  return opt ?? [];
}

/** `undefined` = key omitted; `[]` = explicit empty list. */
function parseYamlOptionalList(front: string, key: string): string[] | undefined {
  const lines = front.split(/\r?\n/);
  const prefix = `${key}:`;
  const out: string[] = [];
  let inList = false;
  for (const line of lines) {
    const t = line.trim();
    if (!inList) {
      if (t === prefix || t.startsWith(`${prefix} `)) inList = true;
      continue;
    }
    if (t.startsWith("- ")) {
      out.push(t.slice(2).trim());
      continue;
    }
    if (t !== "" && !t.startsWith("#")) break;
  }
  return inList ? out : undefined;
}

/**
 * Localized fields round-trip as flat `<field>_<locale>:` lines rather than a nested YAML
 * block — the daemon's front-matter reader matches keys by `trim().strip_prefix("name:")`,
 * so an indented `name:` inside a nested map would hijack the top-level name.
 */
function parseLocalized(front: string, field: "name" | "description"): Record<string, string> | undefined {
  const re = new RegExp(`^${field}_([A-Za-z]{2}(?:-[A-Za-z]{2,8})?):\\s*(.+)$`, "gm");
  const out: Record<string, string> = {};
  for (const m of front.matchAll(re)) {
    const locale = m[1] ?? "";
    const value = (m[2] ?? "").trim();
    if (locale !== "" && value !== "") out[locale] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Pack-relative path guard: metadata may only point inside the pack. Absolute paths,
 * drive letters, UNC prefixes and `..` segments are rejected so a hostile pack cannot
 * make the installer copy `/etc/passwd` or `C:\Windows\...` into the user's laji root.
 */
export function isSafePackRelPath(rel: string): boolean {
  const t = rel.trim();
  if (t === "") return false;
  if (t.startsWith("/") || t.startsWith("\\")) return false;
  if (/^[A-Za-z]:/.test(t)) return false;
  if (t.includes("\0")) return false;
  return t.split(/[\\/]+/).every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/** Installed avatar file name for an expert (extension preserved). */
export function avatarFileName(id: string, sourceRelPath: string): string {
  return `${id}.${avatarExt(sourceRelPath)}`;
}

/** File-name stem for a team member avatar; the extension is only known at install time. */
export function memberAvatarPrefix(teamId: string, memberId: string): string {
  return `${teamId}--${memberId}`;
}

/** Installed avatar file name for a team member. */
export function memberAvatarFileName(teamId: string, memberId: string, sourceRelPath: string): string {
  return `${memberAvatarPrefix(teamId, memberId)}.${avatarExt(sourceRelPath)}`;
}

function avatarExt(sourceRelPath: string): string {
  return /\.([A-Za-z0-9]+)$/.exec(sourceRelPath.trim())?.[1]?.toLowerCase() ?? "png";
}

/** MIME type for an avatar by extension; unknown extensions fall back to PNG. */
export function avatarMimeType(fileName: string): string {
  switch (/\.([A-Za-z0-9]+)$/.exec(fileName)?.[1]?.toLowerCase()) {
    case "svg":
      return "image/svg+xml";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "avif":
      return "image/avif";
    default:
      return "image/png";
  }
}

/** Pick the best localized value for `locale`, falling back to the canonical base value. */
export function pickLocalized(
  base: string,
  localized: Record<string, string> | undefined,
  locale: string,
): string {
  if (!localized) return base;
  const norm = locale.trim().replace("_", "-");
  const lang = norm.split("-")[0] ?? norm;
  return (
    localized[norm] ??
    localized[norm.toLowerCase()] ??
    localized[lang] ??
    localized[lang.toLowerCase()] ??
    (norm === "zh-CN" || norm === "zh" ? localized.zh : undefined) ??
    base
  );
}

export function parseExpertMetadata(raw: string): ExpertMetadata {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`invalid ${EXPERT_METADATA_FILE}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${EXPERT_METADATA_FILE} must be a JSON object`);
  }
  const o = parsed as Record<string, unknown>;
  const id = typeof o.id === "string" ? o.id.trim() : "";
  // `name` / `description` also accept a locale map; the explicit `_i18n` sibling still wins.
  const nameText = parseLocalizedText(o.name);
  const name = nameText?.base ?? "";
  const descriptionText = parseLocalizedText(o.description);
  const description = descriptionText?.base ?? "";
  const filesRaw = o.files;
  if (filesRaw === null || typeof filesRaw !== "object" || Array.isArray(filesRaw)) {
    throw new Error(`${EXPERT_METADATA_FILE} requires files.persona`);
  }
  const persona = typeof (filesRaw as Record<string, unknown>).persona === "string"
    ? ((filesRaw as Record<string, unknown>).persona as string).trim()
    : "";
  if (persona === "") throw new Error(`${EXPERT_METADATA_FILE} requires files.persona`);

  const tools = Array.isArray(o.tools)
    ? o.tools.filter((t): t is string => typeof t === "string" && t.trim() !== "")
    : undefined;
  const mcp_servers = Array.isArray(o.mcp_servers)
    ? o.mcp_servers.filter((t): t is string => typeof t === "string" && t.trim() !== "")
    : undefined;
  const skills = Array.isArray(o.skills)
    ? o.skills.filter((t): t is string => typeof t === "string" && t.trim() !== "")
    : undefined;
  const tags = parseLocalizedTextList(o.tags);
  const prompts = parseLocalizedTextList(o.prompts);
  const when = Array.isArray(o.when)
    ? o.when.filter((t): t is string => typeof t === "string" && t.trim() !== "")
    : [];
  const not_when = Array.isArray(o.not_when)
    ? o.not_when.filter((t): t is string => typeof t === "string" && t.trim() !== "")
    : [];

  const professionText = parseLocalizedText(o.profession);
  const defaultPromptText = parseLocalizedText(o.defaultPrompt);

  const kind: ExpertKind | undefined =
    o.kind === "team" ? "team" : o.kind === "expert" ? "expert" : undefined;
  const lead = typeof o.lead === "string" && o.lead.trim() !== "" ? o.lead.trim() : undefined;
  const members = parseTeamMembers(o.members);
  const routes = parseTeamRoutes(o.routes);
  const usageCount =
    typeof o.usageCount === "number" && Number.isFinite(o.usageCount) && o.usageCount >= 0
      ? Math.floor(o.usageCount)
      : undefined;

  return {
    id,
    name,
    description,
    version: typeof o.version === "string" ? o.version.trim() : undefined,
    files: { persona },
    kind: kind === "team" ? "team" : undefined,
    lead,
    members,
    routes,
    usageCount,
    preset: typeof o.preset === "string" && o.preset.trim() !== "" ? o.preset.trim() : undefined,
    model: typeof o.model === "string" && o.model.trim() !== "" ? o.model.trim() : undefined,
    tools: tools && tools.length > 0 ? tools : undefined,
    mcp_servers: mcp_servers !== undefined ? mcp_servers : undefined,
    skills: skills !== undefined ? skills : undefined,
    tags,
    domain: str(o.domain),
    domain_i18n: parseLocaleMap(o.domain_i18n),
    avatar: str(o.avatar),
    author: parseAuthor(o.author),
    profession: professionText?.base,
    profession_i18n: parseLocaleMap(o.profession_i18n) ?? professionText?.i18n,
    name_i18n: parseLocaleMap(o.name_i18n) ?? nameText?.i18n,
    description_i18n: parseLocaleMap(o.description_i18n) ?? descriptionText?.i18n,
    defaultPrompt: defaultPromptText?.base,
    defaultPrompt_i18n: parseLocaleMap(o.defaultPrompt_i18n) ?? defaultPromptText?.i18n,
    assetsNote: str(o.assetsNote),
    binNote: str(o.binNote),
    binNote_i18n: parseLocaleMap(o.binNote_i18n),
    prompts,
    when,
    not_when,
  };
}

/** Locale whose value becomes `base` when a field is written as a locale map. */
export const DEFAULT_LOCALE = "zh";

/**
 * Accept a metadata text field written either as a plain string or as a locale map
 * (`{"zh": "...", "en": "..."}`), normalized to `{ base, i18n }`.
 *
 * Authors get the concise form for single-language packs and the locale-map form when a pack
 * ships translations, without every consumer branching on the input shape. `base` prefers the
 * default locale, then `en`, then the first declared key — a locale map must never resolve to
 * an empty string, because `base` is what lands in the compiled front matter.
 */
export function parseLocalizedText(raw: unknown): LocalizedText | undefined {
  if (typeof raw === "string") {
    const v = raw.trim();
    return v === "" ? undefined : { base: v };
  }
  const map = parseLocaleMap(raw);
  if (!map) return undefined;
  const base = firstNonEmpty(map, [DEFAULT_LOCALE, "zh-CN", "en", ...Object.keys(map)]);
  if (base === "") return undefined;
  return { base, i18n: map };
}

function firstNonEmpty(map: Record<string, string>, order: readonly string[]): string {
  for (const key of order) {
    const v = map[key];
    if (v !== undefined && v !== "") return v;
  }
  return "";
}

/** Same normalization for a list field (`tags` / `prompts`), one entry at a time. */
export function parseLocalizedTextList(raw: unknown): LocalizedText[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: LocalizedText[] = [];
  for (const item of raw) {
    const text = parseLocalizedText(item);
    if (text) out.push(text);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Revive `LocalizedText[]` from the compiled `display:` blob, where entries have already been
 * normalized to `{ base, i18n }` by `buildExpertDisplay`.
 */
function reviveLocalizedTextList(raw: unknown): LocalizedText[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: LocalizedText[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const base = str(o.base);
    if (base === undefined) continue;
    out.push({ base, i18n: parseLocaleMap(o.i18n) });
  }
  return out.length > 0 ? out : undefined;
}

function parseAuthor(raw: unknown): ExpertAuthor | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const name = typeof o.name === "string" ? o.name.trim() : "";
  if (name === "") return undefined;
  return {
    name,
    email: typeof o.email === "string" && o.email.trim() !== "" ? o.email.trim() : undefined,
    url: typeof o.url === "string" && o.url.trim() !== "" ? o.url.trim() : undefined,
  };
}

/**
 * Parse the `display:` front-matter line. A malformed blob degrades to "no extras" instead of
 * failing the load: display data is cosmetic, and losing the whole expert because one JSON line
 * got corrupted would be a far worse outcome than a plain card.
 */
export function parseExpertDisplay(raw: string | undefined): ExpertDisplay | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const o = parsed as Record<string, unknown>;
  const display: ExpertDisplay = {
    profession: str(o.profession),
    profession_i18n: parseLocaleMap(o.profession_i18n),
    author: parseAuthor(o.author),
    // `tags` / `prompts` are stored already normalized (`{ base, i18n }`), NOT in the authored
    // `string | locale-map` form — re-running the authored-form parser here would read `base`
    // as a locale name and silently drop every translation.
    tags: reviveLocalizedTextList(o.tags),
    prompts: reviveLocalizedTextList(o.prompts),
    defaultPrompt: str(o.defaultPrompt),
    defaultPrompt_i18n: parseLocaleMap(o.defaultPrompt_i18n),
    domain_i18n: parseLocaleMap(o.domain_i18n),
    binNote: str(o.binNote),
    binNote_i18n: parseLocaleMap(o.binNote_i18n),
  };
  return Object.values(display).some((v) => v !== undefined) ? display : undefined;
}

/** Trimmed non-empty string, or `undefined`. */
function str(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim();
  return v === "" ? undefined : v;
}

/** `{ zh: "...", en: "..." }` — unknown shapes are dropped rather than throwing. */
function parseLocaleMap(raw: unknown): Record<string, string> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [locale, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    const v = value.trim();
    if (locale.trim() !== "" && v !== "") out[locale.trim()] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseTeamMembers(raw: unknown): TeamMemberMeta[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: TeamMemberMeta[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id.trim() : "";
    if (id === "") continue;
    const tools = Array.isArray(o.tools)
      ? o.tools.filter((t): t is string => typeof t === "string" && t.trim() !== "")
      : undefined;
    const nameText = parseLocalizedText(o.name);
    const professionText = parseLocalizedText(o.profession);
    out.push({
      id,
      name: nameText?.base ?? id,
      profession: professionText?.base ?? "",
      name_i18n: parseLocaleMap(o.name_i18n) ?? nameText?.i18n,
      profession_i18n: parseLocaleMap(o.profession_i18n) ?? professionText?.i18n,
      role: o.role === "lead" ? "lead" : "member",
      tools: tools && tools.length > 0 ? tools : undefined,
      preset: str(o.preset),
      avatar: str(o.avatar),
    });
  }
  return out.length > 0 ? out : undefined;
}

function parseTeamRoutes(raw: unknown): TeamRouteMeta[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: TeamRouteMeta[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id.trim() : "";
    const flow = Array.isArray(o.flow)
      ? o.flow.filter((t): t is string => typeof t === "string" && t.trim() !== "")
      : [];
    if (id === "" || flow.length === 0) continue;
    out.push({
      id,
      when: typeof o.when === "string" ? o.when.trim() : "",
      flow,
      gates: parseTeamGates(o.gates),
    });
  }
  return out.length > 0 ? out : undefined;
}

function parseTeamGates(raw: unknown): TeamGateMeta[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: TeamGateMeta[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const require = Array.isArray(o.require)
      ? o.require.filter((t): t is string => typeof t === "string" && t.trim() !== "")
      : [];
    const after = typeof o.after === "string" && o.after.trim() !== "" ? o.after.trim() : undefined;
    const onFail =
      typeof o.onFail === "string" && (GATE_ON_FAIL_MODES as readonly string[]).includes(o.onFail.trim())
        ? (o.onFail.trim() as GateOnFail)
        : undefined;
    const maxRounds =
      typeof o.maxRounds === "number" && Number.isFinite(o.maxRounds) ? Math.floor(o.maxRounds) : undefined;
    out.push({ after, require, onFail, maxRounds });
  }
  return out.length > 0 ? out : undefined;
}

function isTeam(meta: ExpertMetadata): boolean {
  return meta.kind === "team" || meta.members !== undefined || meta.routes !== undefined;
}

export function validateExpertMetadata(meta: ExpertMetadata, personaBody: string): string | null {
  if (!ID_RE.test(meta.id)) return "id must be lowercase letters, digits, and hyphens (start with letter)";
  if (meta.name.trim() === "") return "metadata must include name";
  if (meta.description.trim() === "") return "metadata must include description";
  if (personaBody.trim() === "") return "persona body must not be empty";
  if (meta.when.length === 0) return "metadata must include at least one when entry";
  if (meta.not_when.length === 0) return "metadata must include at least one not_when entry";
  const avatarProblem = validateAvatarPath(meta.avatar, "avatar");
  if (avatarProblem) return avatarProblem;
  if (!isTeam(meta)) return null;

  // Team packs fail fast: a typo in a member id must break at load time, not silently at run time.
  const members = meta.members ?? [];
  if (members.length === 0) return "team metadata must include at least one members entry";
  const lead = meta.lead ?? members.find((m) => m.role === "lead")?.id;
  if (!lead) return "team metadata must declare lead (or mark one member role: \"lead\")";
  if (!members.some((m) => m.id === lead)) return `team lead \`${lead}\` is not in members`;
  const seen = new Set<string>();
  for (const m of members) {
    if (!MEMBER_ID_RE.test(m.id)) return `team member id \`${m.id}\` must match ^[a-z][a-z0-9-]*$`;
    if (seen.has(m.id)) return `team member id \`${m.id}\` is duplicated`;
    seen.add(m.id);
    if (m.id === meta.id) return `team member id \`${m.id}\` collides with the team id`;
    const memberAvatarProblem = validateAvatarPath(m.avatar, `member \`${m.id}\` avatar`);
    if (memberAvatarProblem) return memberAvatarProblem;
  }
  const routes = meta.routes ?? [];
  if (routes.length === 0) return "team metadata must include at least one routes entry";
  const routeIds = new Set<string>();
  for (const r of routes) {
    if (routeIds.has(r.id)) return `route id \`${r.id}\` is duplicated`;
    routeIds.add(r.id);
    for (const step of r.flow) {
      if (!seen.has(step)) return `route \`${r.id}\` references unknown member \`${step}\``;
    }
    const gateProblem = validateGates(r);
    if (gateProblem) return gateProblem;
  }
  return null;
}

/** Gates are the part authors get wrong most often, so every field is checked explicitly. */
function validateGates(route: TeamRouteMeta): string | null {
  const gates = route.gates ?? [];
  for (let i = 0; i < gates.length; i++) {
    const g = gates[i]!;
    const where = `route \`${route.id}\` gate #${i + 1}`;
    if (g.require.length === 0) return `${where} must include at least one require entry`;
    if (g.after !== undefined && !route.flow.includes(g.after)) {
      return `${where} references \`${g.after}\`, which is not in the route flow`;
    }
    if (g.onFail !== undefined && !(GATE_ON_FAIL_MODES as readonly string[]).includes(g.onFail)) {
      return `${where} onFail must be one of ${GATE_ON_FAIL_MODES.join(" / ")}`;
    }
    if (g.maxRounds !== undefined) {
      if (!Number.isInteger(g.maxRounds) || g.maxRounds < 1 || g.maxRounds > 5) {
        return `${where} maxRounds must be an integer between 1 and 5`;
      }
      if (g.onFail !== undefined && g.onFail !== "retry") {
        return `${where} maxRounds only applies when onFail is "retry"`;
      }
    }
  }
  return null;
}

/** Reject absolute paths / traversal so a pack cannot copy arbitrary host files on install. */
function validateAvatarPath(rel: string | undefined, label: string): string | null {
  if (rel === undefined) return null;
  if (!isSafePackRelPath(rel)) {
    return `${label} \`${rel}\` must be a relative path inside the pack (no leading slash, no \`..\`)`;
  }
  return null;
}

/**
 * Compile a pack into agentd-consumable front matter + body.
 * `opts.teamOwner` stamps member files with the owning team id so the hub can hide them.
 * `opts.avatarFile` / `opts.appendix` are filled in by the installer (installed avatar file
 * name + the generated roster/route/asset appendix) — pack authors never write either.
 */
export function compileExpertMarkdown(
  meta: ExpertMetadata,
  personaBody: string,
  opts: { teamOwner?: string; avatarFile?: string; appendix?: string } = {},
): string {
  const lines = [
    "---",
    `id: ${meta.id}`,
    `name: ${meta.name}`,
    `description: ${meta.description}`,
  ];
  lines.push("when:");
  for (const w of meta.when) lines.push(`  - ${w}`);
  lines.push("not_when:");
  for (const w of meta.not_when) lines.push(`  - ${w}`);
  if (meta.kind === "team") lines.push(`kind: team`);
  if (meta.domain) lines.push(`domain: ${meta.domain}`);
  if (opts.teamOwner) lines.push(`${TEAM_OWNER_KEY}: ${opts.teamOwner}`);
  if (opts.avatarFile) lines.push(`avatar: ${opts.avatarFile}`);
  if (meta.preset) lines.push(`preset: ${meta.preset}`);
  if (meta.model) lines.push(`model: ${meta.model}`);
  if (meta.tools && meta.tools.length > 0) {
    lines.push("tools:");
    for (const t of meta.tools) lines.push(`  - ${t}`);
  }
  if (meta.mcp_servers !== undefined) {
    lines.push("mcp_servers:");
    for (const s of meta.mcp_servers) lines.push(`  - ${s}`);
  }
  if (meta.skills !== undefined) {
    lines.push("skills:");
    for (const s of meta.skills) lines.push(`  - ${s}`);
  }
  // Localized keys go last: the daemon reader resolves `name:`/`description:` by trimmed
  // prefix match, and flat `<field>_<locale>:` lines never collide with those.
  for (const [locale, value] of Object.entries(meta.name_i18n ?? {})) {
    lines.push(`name_${locale}: ${value}`);
  }
  for (const [locale, value] of Object.entries(meta.description_i18n ?? {})) {
    lines.push(`description_${locale}: ${value}`);
  }
  // Hub-only fields ride one JSON line: the daemon ignores unknown keys, and this keeps
  // localized `tags` / `prompts` entries expressible in flat YAML at all.
  const display = buildExpertDisplay(meta);
  if (display) lines.push(`display: ${JSON.stringify(display)}`);
  lines.push("---", "");
  const body = [personaBody.trim()];
  if (opts.appendix && opts.appendix.trim() !== "") body.push("", opts.appendix.trim());
  lines.push(body.join("\n"), "");
  return lines.join("\n");
}

export interface PackAppendixOpts {
  /** Installed `assets/` files with pack-relative labels and absolute paths. */
  assets?: { rel: string; abs: string }[];
  /** Author-supplied explanation of what `assets/` is for. */
  assetsNote?: string;
  /** Installed `bin/` scripts with pack-relative labels and absolute paths. */
  bins?: { rel: string; abs: string }[];
  /** Author-supplied explanation of what the bundled scripts do. */
  binNote?: string;
  /** Skill names installed from the pack's `skills/` folder (already in the skills catalog). */
  bundledSkills?: string[];
}

/**
 * Generated appendix appended to the persona at install time — for every pack, not just teams.
 *
 * The roster / routes / gates live in `metadata.json`, but the daemon only ever receives the
 * compiled body — so a hand-written table in `persona.md` would be a second source of truth
 * that silently drifts from the metadata the hub renders. The same argument applies to the
 * installed locations of bundled assets and scripts: only the installer knows the absolute
 * paths, so only the installer can tell the model where they actually landed.
 *
 * `spec` is `null` for a single-role pack; the bundled payload sections render either way.
 */
export function renderPackAppendix(spec: ResolvedTeamSpec | null, opts: PackAppendixOpts = {}): string {
  const out: string[] = [];
  out.push("<!-- 以下内容由 metadata.json 自动生成，请勿手工编辑；改 metadata.json 后重新安装即可。 -->");
  out.push("");

  if (spec) {
    out.push("## 团队花名册（Team roster）");
    out.push("");
    out.push("成员文件在专家列表中是隐藏的，本表是成员 id 的唯一权威来源——用 `builtin:subagent` 时 `agent` 必须填这里的 `id`。");
    out.push("");
    out.push("| 成员 id (`agent`) | 姓名 | 角色 | 职责 |");
    out.push("|---|---|---|---|");
    for (const m of spec.members) {
      const role = m.id === spec.lead ? "lead（主理人）" : "member";
      out.push(`| \`${m.id}\` | ${m.name} | ${role} | ${m.profession} |`);
    }
    out.push("");
  }

  if (spec && spec.routes.length > 0) {
    const anyGates = spec.routes.some((r) => (r.gates?.length ?? 0) > 0);
    out.push(anyGates ? "## SOP 路由与质量闸门（Routes & gates）" : "## SOP 路由（Routes）");
    out.push("");
    out.push(
      anyGates
        ? "先按「触发条件」选一条路由，再按 flow 顺序逐步委派；**每一步的产出必须逐条通过闸门判定才能进入下一步**。"
        : "先按「触发条件」选一条路由，再按 flow 顺序逐步委派。",
    );
    out.push("");
    for (const r of spec.routes) {
      out.push(`### 路由 \`${r.id}\``);
      out.push("");
      if (r.when) {
        out.push(`- 触发条件：${r.when}`);
      }
      out.push(`- 执行顺序：${r.flow.map((s) => `\`${s}\``).join(" → ")}`);
      const gates = r.gates ?? [];
      for (const g of gates) {
        const scope = g.after ? `\`${g.after}\` 产出后` : "本路由全部步骤完成后";
        const onFail = g.onFail ?? GATE_DEFAULT_ON_FAIL;
        const rounds = onFail === "retry" ? `，最多 ${g.maxRounds ?? GATE_DEFAULT_MAX_ROUNDS} 轮` : "";
        out.push(`  - **判定点：${scope}**`);
        for (const req of g.require) out.push(`    - [ ] ${req}`);
        out.push(`    - 不通过处置：\`${onFail}\`${rounds}${GATE_FAIL_HINT[onFail]}`);
      }
      out.push("");
    }
  }

  if (opts.bundledSkills && opts.bundledSkills.length > 0) {
    out.push("## 随包技能（已装入 skills catalog）");
    out.push("");
    for (const name of opts.bundledSkills) out.push(`- \`${name}\``);
    out.push("");
  }

  if (opts.assets && opts.assets.length > 0) {
    out.push("## 随包参考资产（assets）");
    out.push("");
    if (opts.assetsNote) out.push(opts.assetsNote, "");
    out.push("需要时用 `builtin:read_file` 按下面的绝对路径读取，不要凭记忆编造内容：");
    out.push("");
    for (const a of opts.assets) out.push(`- \`${a.rel}\` → \`${a.abs}\``);
    out.push("");
  }

  if (opts.bins && opts.bins.length > 0) {
    out.push("## 随包脚本（bin，会在本机真实执行）");
    out.push("");
    if (opts.binNote) out.push(opts.binNote, "");
    out.push("调用前必须满足全部条件，否则不要执行：");
    out.push("");
    out.push("1. 用户明确要求做这件事——不要因为「包里有」就顺手跑一下；");
    out.push("2. 你已经读过该脚本内容，能说清它会读取/写入什么；");
    out.push("3. 你已向用户说明要跑哪个脚本、参数是什么、会改变什么。");
    out.push("");
    out.push("用终端工具按下面的绝对路径调用（工作目录已随包固定，请显式传参数，不要依赖相对路径）：");
    out.push("");
    for (const b of opts.bins) out.push(`- \`${b.rel}\` → \`${b.abs}\``);
    out.push("");
  }

  // `out` holds only the provenance comment when the pack ships nothing to describe — every
  // pack would otherwise get a stub comment appended for no reason.
  if (out.length <= 2) return "";
  return out.join("\n").trimEnd();
}

const GATE_FAIL_HINT: Record<GateOnFail, string> = {
  retry: "（把判定不通过的条目原文退回该成员重做）",
  escalate: "（停止重试，把问题和证据升级给用户）",
  abort: "（立即终止该路由，向用户说明卡在哪一步）",
};

export function parseExpert(raw: string): { front: ExpertFront; body: string } {
  const { front, body } = splitFrontMatter(raw);
  const id = parseYamlLine(front, "id") ?? "";
  const name = parseYamlLine(front, "name") ?? id;
  const description = parseYamlLine(front, "description") ?? "";
  if (id === "") throw new Error("expert front matter requires id:");
  const tools = parseYamlList(front, "tools");
  const mcp_servers = parseYamlOptionalList(front, "mcp_servers");
  const skills = parseYamlOptionalList(front, "skills");
  return {
    front: {
      id,
      name,
      description,
      preset: parseYamlLine(front, "preset"),
      model: parseYamlLine(front, "model"),
      tools: tools.length > 0 ? tools : undefined,
      mcp_servers,
      skills,
      when: parseYamlList(front, "when"),
      not_when: parseYamlList(front, "not_when"),
      kind: parseYamlLine(front, "kind") === "team" ? "team" : undefined,
      team: parseYamlLine(front, TEAM_OWNER_KEY),
      domain: parseYamlLine(front, "domain"),
      avatar: parseYamlLine(front, "avatar"),
      name_i18n: parseLocalized(front, "name"),
      description_i18n: parseLocalized(front, "description"),
      display: parseExpertDisplay(parseYamlLine(front, "display")),
    },
    body: body.trim(),
  };
}

export function validateExpert(raw: string): string | null {
  try {
    const { front, body } = parseExpert(raw);
    if (!ID_RE.test(front.id)) return "id must be lowercase letters, digits, and hyphens (start with letter)";
    if (front.name.trim() === "") return "front matter must include name:";
    if (front.description.trim() === "") return "front matter must include description:";
    if (body.trim() === "") return "expert body must not be empty";
    const when = front.when ?? [];
    const notWhen = front.not_when ?? [];
    if (when.length === 0) return "front matter must include when: with at least one item";
    if (notWhen.length === 0) return "front matter must include not_when: with at least one item";
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

export function defaultExpertTemplate(id = "my-expert"): string {
  return compileExpertMarkdown(
    {
      id,
      name: "My Expert",
      description: "Short persona summary for the hub card.",
      version: "1.0.0",
      files: { persona: "persona.md" },
      when: ["Task clearly matches this persona's domain"],
      not_when: ["Off-repo lookup or unrelated general chat"],
    },
    `# Persona

Describe how this expert should behave, what it prioritizes, and any constraints.
`,
  );
}

/** Filename for user-authored experts (distinct from plugin \`{plugin}--{id}.md\`). */
export function customExpertFileName(id: string): string {
  return `custom--${id}.md`;
}

/** Pack-relative persona path convention for team members: `members/<id>/persona.md`. */
export function memberPersonaRelPath(memberId: string): string {
  return `members/${memberId}/persona.md`;
}

/** Resolved team topology (members normalized, lead guaranteed). */
export interface ResolvedTeamSpec {
  lead: string;
  members: TeamMemberMeta[];
  routes: TeamRouteMeta[];
}

/** `null` when the pack is a single-role expert. */
export function resolveTeamSpec(meta: ExpertMetadata): ResolvedTeamSpec | null {
  if (!isTeam(meta)) return null;
  const members = (meta.members ?? []).map((m) => ({ ...m }));
  const lead = meta.lead ?? members.find((m) => m.role === "lead")?.id ?? members[0]?.id ?? "";
  for (const m of members) m.role = m.id === lead ? "lead" : "member";
  return { lead, members, routes: meta.routes ?? [] };
}

/** True when a pack declares team topology. */
export function isTeamMetadata(meta: ExpertMetadata): boolean {
  return isTeam(meta);
}

/** A route with gate defaults resolved, ready for the hub to render. */
export interface ResolvedRouteCard {
  id: string;
  when: string;
  flow: string[];
  gates?: { after?: string; require: string[]; onFail: GateOnFail; maxRounds?: number }[];
}

/**
 * Fill in gate defaults so the UI never has to re-derive them (and can never disagree with
 * what `renderTeamAppendix` told the model).
 */
export function resolveRouteCards(routes: TeamRouteMeta[]): ResolvedRouteCard[] {
  return routes.map((r) => ({
    id: r.id,
    when: r.when,
    flow: [...r.flow],
    gates:
      r.gates && r.gates.length > 0
        ? r.gates.map((g) => ({
            after: g.after,
            require: [...g.require],
            onFail: g.onFail ?? GATE_DEFAULT_ON_FAIL,
            maxRounds: (g.onFail ?? GATE_DEFAULT_ON_FAIL) === "retry" ? (g.maxRounds ?? GATE_DEFAULT_MAX_ROUNDS) : undefined,
          }))
        : undefined,
  }));
}

/** Hidden expert file name for a team member (never surfaced in the hub). */
export function teamMemberFileName(teamId: string, memberId: string): string {
  return `team--${teamId}--${memberId}.md`;
}
