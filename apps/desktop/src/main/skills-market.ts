// Bundled Skills Market catalog — reads `packs/skills/*/SKILL.md` shipped with the app.
//
// Dev on Windows (`dev-windows.ps1`) runs from `%LOCALAPPDATA%/laji-dev/apps/desktop`
// while skill packs live in the real repo (`LAJI_DEV_REPO/packs/skills`).

import * as fs from "node:fs";
import * as path from "node:path";

import type { SkillMarketEntry } from "../shared/desktop-messages";
import { parseSkill } from "../shared/skill-format";

interface PackMeta {
  version?: string;
  category?: string;
  downloads?: number;
  rating?: number;
  homepage?: string;
}

/** Resolve candidate directories that may contain bundled market skills (first match wins for display root). */
export function skillsMarketCandidates(appRoot: string, packaged: boolean): string[] {
  const out: string[] = [];
  const push = (p: string) => {
    const norm = path.normalize(p);
    if (!out.includes(norm)) out.push(norm);
  };

  if (packaged) {
    push(path.join(process.resourcesPath, "packs", "skills"));
    return out;
  }

  const repo = process.env.LAJI_DEV_REPO?.trim();
  if (repo) {
    push(path.join(repo, "packs", "skills"));
  }

  push(path.join(appRoot, "..", "..", "packs", "skills"));

  let dir = appRoot;
  for (let i = 0; i < 8; i++) {
    push(path.join(dir, "packs", "skills"));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return out;
}

/** First existing market skills root, or the primary fallback path for diagnostics. */
export function skillsMarketRoot(appRoot: string, packaged: boolean): string {
  for (const candidate of skillsMarketCandidates(appRoot, packaged)) {
    if (fs.existsSync(candidate)) return candidate;
  }
  const [first] = skillsMarketCandidates(appRoot, packaged);
  return first ?? path.join(appRoot, "..", "..", "packs", "skills");
}

export function listMarketSkills(root: string): SkillMarketEntry[] {
  return listMarketSkillsFromRoots([root]);
}

/** Merge skills from multiple roots; later roots do not override existing ids. */
export function listMarketSkillsFromRoots(roots: string[]): SkillMarketEntry[] {
  const byId = new Map<string, SkillMarketEntry>();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of scanMarketRoot(root)) {
      if (!byId.has(entry.id)) byId.set(entry.id, entry);
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function scanMarketRoot(root: string): SkillMarketEntry[] {
  const entries: SkillMarketEntry[] = [];
  for (const name of fs.readdirSync(root).sort()) {
    const dir = path.join(root, name);
    if (!fs.statSync(dir).isDirectory()) continue;
    const skillPath = path.join(dir, "SKILL.md");
    if (!fs.existsSync(skillPath)) continue;
    try {
      const raw = fs.readFileSync(skillPath, "utf8");
      const parsed = parseSkill(raw);
      const id = parsed.front.name || name;
      const meta = readPackMeta(dir, id);
      entries.push({
        id,
        name: id,
        description: parsed.front.description,
        category: meta.category ?? categoryFor(id),
        version: meta.version ?? "1.0.0",
        path: skillPath,
        dir,
        catalog: "bundled",
        downloads: meta.downloads ?? defaultDownloads(id),
        rating: meta.rating ?? defaultRating(id),
        homepage: meta.homepage ?? "",
      });
    } catch {
      // skip malformed packs
    }
  }
  return entries;
}

function readPackMeta(dir: string, id: string): PackMeta {
  void id;
  const meta = path.join(dir, "pack.json");
  if (!fs.existsSync(meta)) return {};
  try {
    return JSON.parse(fs.readFileSync(meta, "utf8")) as PackMeta;
  } catch {
    return {};
  }
}

function categoryFor(id: string): string {
  if (id.includes("wsl") || id.includes("shell")) return "devops";
  if (id.includes("review") || id.includes("test") || id.includes("debug")) return "workflow";
  if (id.includes("nerve") || id.includes("coding")) return "nerve";
  return "general";
}

/** Stable pseudo-stats when pack.json omits them (UI-only, not synced). */
function defaultDownloads(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 1_000_000;
  return 50_000 + (h % 800_000);
}

function defaultRating(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 17 + id.charCodeAt(i)) % 500;
  return 40 + (h % 460);
}
