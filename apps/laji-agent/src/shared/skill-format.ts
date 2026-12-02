// SKILL.md front matter parser (Cursor / Laji skill format).

export interface SkillFrontMatter {
  name: string;
  description: string;
  /**
   * Optional localized `description` variants keyed by locale, authored in SKILL.md front
   * matter as ONE-LINE JSON (`description_i18n: {"en": "..."}`) — same convention as the
   * expert pack's `display:` line. Malformed JSON is dropped rather than failing: the base
   * `description` remains canonical and a bad translation must not sink the skill.
   */
  descriptionI18n?: Record<string, string>;
}

export interface ParsedSkill {
  front: SkillFrontMatter;
  body: string;
  raw: string;
}

const NAME_RE = /^[a-z][a-z0-9-]*$/;

/** Split `---` YAML front matter from Markdown body. */
export function splitSkillFrontMatter(raw: string): { front: string; body: string } {
  const trimmed = raw.trimStart().replace(/^\uFEFF/, "");
  if (!trimmed.startsWith("---")) return { front: "", body: trimmed };
  const rest = trimmed.slice(3).replace(/^\r?\n/, "");
  const end = rest.search(/\r?\n---/);
  if (end < 0) return { front: "", body: trimmed };
  const front = rest.slice(0, end);
  const body = rest.slice(end).replace(/^\r?\n---\r?\n?/, "");
  return { front, body };
}

/** Parse `name:` and `description:` from front matter lines (supports folded `>-` blocks). */
export function parseFrontMatter(front: string): SkillFrontMatter {
  let name = "";
  let description = "";
  let descriptionI18n: Record<string, string> | undefined;
  const lines = front.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const nameMatch = line.match(/^name:\s*(.+)$/);
    if (nameMatch) {
      name = nameMatch[1]!.trim();
      i += 1;
      continue;
    }
    const descInline = line.match(/^description:\s*(.+)$/);
    if (descInline && !descInline[1]!.startsWith(">-") && !descInline[1]!.startsWith("|")) {
      description = descInline[1]!.trim();
      i += 1;
      continue;
    }
    const descBlock = line.match(/^description:\s*(>-|>\s*|>\|-|\|)\s*$/);
    if (descBlock) {
      const parts: string[] = [];
      i += 1;
      while (i < lines.length) {
        const l = lines[i] ?? "";
        if (/^\S/.test(l) && !l.startsWith(" ")) break;
        parts.push(l.trim());
        i += 1;
      }
      description = parts.join(" ").trim();
      continue;
    }
    // `description_i18n:` must be checked AFTER the plain `description:` matches above —
    // both share the `description` prefix but only this key carries an inline JSON map.
    const descI18nMatch = line.match(/^description_i18n:\s*(\{.*\})\s*$/);
    if (descI18nMatch) {
      try {
        const parsed: unknown = JSON.parse(descI18nMatch[1]!);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          const map: Record<string, string> = {};
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === "string" && v.trim() !== "") map[k] = v.trim();
          }
          if (Object.keys(map).length > 0) descriptionI18n = map;
        }
      } catch {
        /* malformed map: keep undefined, base description stays canonical */
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return { name, description, descriptionI18n };
}

export function parseSkill(raw: string): ParsedSkill {
  const { front, body } = splitSkillFrontMatter(raw);
  return { front: parseFrontMatter(front), body: body.trim(), raw };
}

export function validateSkill(raw: string): string | null {
  const { front, body } = splitSkillFrontMatter(raw);
  if (front.trim() === "") return "missing YAML front matter (--- name / description ---)";
  const fm = parseFrontMatter(front);
  if (fm.name === "") return "front matter must include name:";
  if (!NAME_RE.test(fm.name)) return "name must be lowercase letters, digits, and hyphens (start with letter)";
  if (fm.description.trim() === "") return "front matter must include description:";
  if (body.trim() === "") return "skill body must not be empty";
  return null;
}

/** Build a SKILL.md from parts. */
export function formatSkill(front: SkillFrontMatter, body: string): string {
  const desc =
    front.description.includes("\n") || front.description.length > 80
      ? `description: >-\n  ${front.description.replace(/\n/g, "\n  ")}`
      : `description: ${front.description}`;
  return `---\nname: ${front.name}\n${desc}\n---\n\n${body.trim()}\n`;
}

export function defaultSkillTemplate(name: string): string {
  const safe = NAME_RE.test(name) ? name : "my-skill";
  return formatSkill(
    {
      name: safe,
      description: "Describe when the agent should use this skill.",
    },
    `# ${safe}\n\nAdd workflow steps, commands, and checklists here.\n`,
  );
}
