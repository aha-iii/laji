// Expert persona pack: JSON metadata + persona.md (installed runtime uses compiled *.md).

export interface ExpertMetadata {
  id: string;
  name: string;
  description: string;
  version?: string;
  files: { persona: string };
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
  /** Hub detail tags (e.g. domain keywords). */
  tags?: string[];
  /** Suggested user prompts shown in expert detail sheet. */
  prompts?: string[];
  /** 主 Agent catalog：何时委派该专家（至少一条，安装校验必填）。 */
  when: string[];
  /** 主 Agent catalog：何时不要委派（至少一条，安装校验必填）。 */
  not_when: string[];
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
}

const ID_RE = /^[a-z][a-z0-9-]*$/;
export const EXPERT_METADATA_FILE = "metadata.json";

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
  const name = typeof o.name === "string" ? o.name.trim() : "";
  const description = typeof o.description === "string" ? o.description.trim() : "";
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
  const tags = Array.isArray(o.tags)
    ? o.tags.filter((t): t is string => typeof t === "string" && t.trim() !== "")
    : undefined;
  const prompts = Array.isArray(o.prompts)
    ? o.prompts.filter((t): t is string => typeof t === "string" && t.trim() !== "")
    : undefined;
  const when = Array.isArray(o.when)
    ? o.when.filter((t): t is string => typeof t === "string" && t.trim() !== "")
    : [];
  const not_when = Array.isArray(o.not_when)
    ? o.not_when.filter((t): t is string => typeof t === "string" && t.trim() !== "")
    : [];

  return {
    id,
    name,
    description,
    version: typeof o.version === "string" ? o.version.trim() : undefined,
    files: { persona },
    preset: typeof o.preset === "string" && o.preset.trim() !== "" ? o.preset.trim() : undefined,
    model: typeof o.model === "string" && o.model.trim() !== "" ? o.model.trim() : undefined,
    tools: tools && tools.length > 0 ? tools : undefined,
    mcp_servers: mcp_servers !== undefined ? mcp_servers : undefined,
    skills: skills !== undefined ? skills : undefined,
    tags: tags && tags.length > 0 ? tags : undefined,
    prompts: prompts && prompts.length > 0 ? prompts : undefined,
    when,
    not_when,
  };
}

export function validateExpertMetadata(meta: ExpertMetadata, personaBody: string): string | null {
  if (!ID_RE.test(meta.id)) return "id must be lowercase letters, digits, and hyphens (start with letter)";
  if (meta.name.trim() === "") return "metadata must include name";
  if (meta.description.trim() === "") return "metadata must include description";
  if (personaBody.trim() === "") return "persona body must not be empty";
  if (meta.when.length === 0) return "metadata must include at least one when entry";
  if (meta.not_when.length === 0) return "metadata must include at least one not_when entry";
  return null;
}

export function compileExpertMarkdown(meta: ExpertMetadata, personaBody: string): string {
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
  lines.push("---", "", personaBody.trim(), "");
  return lines.join("\n");
}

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
