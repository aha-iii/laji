// Load expert packs from directory or .zip (metadata.json + persona file).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

import {
  EXPERT_METADATA_FILE,
  compileExpertMarkdown,
  memberPersonaRelPath,
  parseExpertMetadata,
  resolveTeamSpec,
  splitFrontMatter,
  validateExpertMetadata,
  type ExpertMetadata,
  type ResolvedTeamSpec,
} from "../shared/expert-format";
import { parseSkill } from "../shared/skill-format";

export interface ExpertPackLoaded {
  meta: ExpertMetadata;
  persona: string;
  packDir: string;
}

/** Team pack hydrated with the lead + member persona bodies. */
export interface TeamPackLoaded extends ExpertPackLoaded {
  team: ResolvedTeamSpec;
  /** Member persona bodies keyed by member id (lead included). */
  memberPersonas: Map<string, string>;
}

/** A skill folder shipped inside the pack (`<pack>/skills/<dir>/SKILL.md`). */
export interface PackBundledSkill {
  /** Skill name from `SKILL.md` front matter (falls back to the folder name). */
  name: string;
  /** Front-matter one-liner, surfaced on the detail sheet's skill cards. */
  description: string;
  /** Front-matter `description_i18n` locale map, when the pack ships translations. */
  descriptionI18n?: Record<string, string>;
  /** Absolute source directory. */
  dir: string;
  /** Pack-relative label for messages, e.g. `skills/api-contract-review`. */
  rel: string;
}

/** A reference file shipped inside the pack (`<pack>/assets/**`). */
export interface PackBundledAsset {
  /** Pack-relative path, e.g. `assets/api-guidelines.md`. */
  rel: string;
  /** Absolute source path. */
  abs: string;
}

/**
 * An executable script shipped inside the pack (`<pack>/bin/**`).
 *
 * Scripts are copied verbatim and never executed by the installer — they only run if the model
 * later invokes them through a terminal tool, and the generated appendix spells out the three
 * conditions for doing so. Kept as its own bundle kind (not a flavour of `assets/`) because the
 * install destination, the ledger entry and the warning the UI shows are all different.
 */
export interface PackBundledBin {
  /** Pack-relative path, e.g. `bin/quality-check.py`. */
  rel: string;
  /** Absolute source path. */
  abs: string;
}

export interface ExpertPackBundles {
  skills: PackBundledSkill[];
  assets: PackBundledAsset[];
  bins: PackBundledBin[];
  /** Absolute pack `assets/` root, or null when the pack ships none. */
  assetsRoot: string | null;
}

export const PACK_SKILLS_DIR = "skills";
export const PACK_ASSETS_DIR = "assets";
export const PACK_BIN_DIR = "bin";

export function resolveExpertPackDir(sourcePath: string): string {
  const stat = fs.statSync(sourcePath);
  if (stat.isDirectory()) {
    if (fs.existsSync(path.join(sourcePath, EXPERT_METADATA_FILE))) return sourcePath;
    throw new Error(`missing ${EXPERT_METADATA_FILE} in ${sourcePath}`);
  }
  if (stat.isFile()) {
    const base = path.basename(sourcePath).toLowerCase();
    if (base === EXPERT_METADATA_FILE) return path.dirname(sourcePath);
    if (base.endsWith(".zip")) {
      return extractExpertZip(sourcePath);
    }
  }
  throw new Error(`expert pack must be a directory with ${EXPERT_METADATA_FILE} or a .zip archive`);
}

/**
 * Read the optional bundled payload of a pack.
 *
 * Convention over configuration: a top-level `skills/` folder is a list of complete skill packs
 * and a top-level `assets/` folder is reference material, no metadata declaration needed.
 * The convention is enforced strictly — a `skills/<dir>` without `SKILL.md` (or a duplicate
 * skill name) aborts the install instead of silently shipping a half-broken pack, because the
 * market scan elsewhere is fail-silent and silently-dropped content is this codebase's worst
 * failure mode.
 */
export function readPackBundles(packDir: string): ExpertPackBundles {
  const skills: PackBundledSkill[] = [];
  const skillsRoot = path.join(packDir, PACK_SKILLS_DIR);
  if (existsDir(skillsRoot)) {
    const seen = new Map<string, string>();
    for (const entry of fs.readdirSync(skillsRoot).sort()) {
      const dir = path.join(skillsRoot, entry);
      if (!existsDir(dir)) continue;
      const skillMd = path.join(dir, "SKILL.md");
      if (!fs.existsSync(skillMd)) {
        throw new Error(
          `bundled skill \`${PACK_SKILLS_DIR}/${entry}\` is missing SKILL.md (every folder under \`${PACK_SKILLS_DIR}/\` must be a complete skill pack)`,
        );
      }
      let name = entry;
      let description = "";
      let descriptionI18n: Record<string, string> | undefined;
      try {
        const parsed = parseSkill(fs.readFileSync(skillMd, "utf8"));
        if (parsed.front.name.trim() !== "") name = parsed.front.name.trim();
        description = parsed.front.description.trim();
        descriptionI18n = parsed.front.descriptionI18n;
      } catch (e) {
        throw new Error(
          `bundled skill \`${PACK_SKILLS_DIR}/${entry}/SKILL.md\` is unreadable: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      const dup = seen.get(name);
      if (dup) {
        throw new Error(`bundled skill name \`${name}\` is declared twice (${dup} and ${PACK_SKILLS_DIR}/${entry})`);
      }
      seen.set(name, `${PACK_SKILLS_DIR}/${entry}`);
      skills.push({ name, description, descriptionI18n, dir, rel: `${PACK_SKILLS_DIR}/${entry}` });
    }
  }

  let assetsRoot: string | null = null;
  const assets: PackBundledAsset[] = [];
  const assetsDir = path.join(packDir, PACK_ASSETS_DIR);
  if (existsDir(assetsDir)) {
    assetsRoot = assetsDir;
    for (const abs of walkFiles(assetsDir)) {
      assets.push({ rel: packRel(packDir, abs), abs });
    }
  }

  const bins: PackBundledBin[] = [];
  const binDir = path.join(packDir, PACK_BIN_DIR);
  if (existsDir(binDir)) {
    for (const abs of walkFiles(binDir)) {
      bins.push({ rel: packRel(packDir, abs), abs });
    }
  }

  return { skills, assets, bins, assetsRoot };
}

/** Normalize to forward slashes so pack-relative labels are identical on every platform. */
function packRel(packDir: string, abs: string): string {
  return path.relative(packDir, abs).split(path.sep).join("/");
}

function existsDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, entry);
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) out.push(...walkFiles(abs));
    else if (stat.isFile()) out.push(abs);
  }
  return out;
}

export function loadExpertPack(packDir: string): ExpertPackLoaded {
  const metaPath = path.join(packDir, EXPERT_METADATA_FILE);
  if (!fs.existsSync(metaPath)) {
    throw new Error(`missing ${EXPERT_METADATA_FILE} in ${packDir}`);
  }
  const meta = parseExpertMetadata(fs.readFileSync(metaPath, "utf8"));
  const personaPath = path.join(packDir, meta.files.persona);
  if (!fs.existsSync(personaPath)) {
    throw new Error(`missing persona file: ${meta.files.persona}`);
  }
  const personaRaw = fs.readFileSync(personaPath, "utf8");
  const personaBody = splitFrontMatter(personaRaw).body;
  const problem = validateExpertMetadata(meta, personaBody);
  if (problem) throw new Error(problem);
  return { meta, persona: personaBody, packDir };
}

export function expertPackToMarkdown(packDir: string): string {
  const { meta, persona } = loadExpertPack(packDir);
  return compileExpertMarkdown(meta, persona);
}

/**
 * Load a team pack: validates the roster, then reads every member persona.
 * A missing member persona is reported instead of silently producing an unusable team.
 */
export function loadTeamPack(packDir: string): TeamPackLoaded {
  const loaded = loadExpertPack(packDir);
  const team = resolveTeamSpec(loaded.meta);
  if (!team) throw new Error(`pack is not a team: ${packDir}`);
  const memberPersonas = new Map<string, string>();
  const missing: string[] = [];
  for (const member of team.members) {
    const rel = memberPersonaRelPath(member.id);
    const abs = path.join(packDir, rel);
    if (!fs.existsSync(abs)) {
      missing.push(member.id);
      continue;
    }
    memberPersonas.set(member.id, splitFrontMatter(fs.readFileSync(abs, "utf8")).body);
  }
  if (missing.length > 0) {
    throw new Error(`team pack missing member persona (${missing.join(", ")}): expected ${memberPersonaRelPath("<id>")}`);
  }
  return { ...loaded, team, memberPersonas };
}

function extractExpertZip(zipPath: string): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "laji-expert-"));
  try {
    execFileSync("tar", ["-xf", zipPath, "-C", tmp], { stdio: "pipe", windowsHide: true });
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw new Error(`failed to extract zip: ${e instanceof Error ? e.message : String(e)}`);
  }
  const nested = findMetadataRoot(tmp);
  if (!nested) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw new Error(`zip must contain ${EXPERT_METADATA_FILE} at root or one level down`);
  }
  return nested;
}

function findMetadataRoot(dir: string): string | null {
  if (fs.existsSync(path.join(dir, EXPERT_METADATA_FILE))) return dir;
  for (const name of fs.readdirSync(dir)) {
    const child = path.join(dir, name);
    if (fs.statSync(child).isDirectory() && fs.existsSync(path.join(child, EXPERT_METADATA_FILE))) {
      return child;
    }
  }
  return null;
}
