// SKILL.md front matter parser (Cursor / Laji skill format).

export interface SkillFrontMatter {
  name: string;
  description: string;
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
    i += 1;
  }
  return { name, description };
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
