// Bundled Experts Market — reads `packs/experts/*/metadata.json` shipped with the app.

import * as fs from "node:fs";
import * as path from "node:path";

import type { ExpertMarketEntry } from "../shared/desktop-messages";
import {
  EXPERT_METADATA_FILE,
  parseExpert,
  parseExpertMetadata,
  resolveRouteCards,
  resolveTeamSpec,
} from "../shared/expert-format";
import { readPackAvatar } from "./expert-avatar";
import { loadExpertPack, readPackBundles } from "./expert-pack";
import { inferDevMirrorRoot } from "./ensure-dev-agent-data-dir";

export function expertsMarketCandidates(appRoot: string, packaged: boolean): string[] {
  const out: string[] = [];
  const push = (p: string) => {
    const norm = path.normalize(p);
    if (!out.includes(norm)) out.push(norm);
  };

  if (packaged) {
    push(path.join(process.resourcesPath ?? "", "packs", "experts"));
    // Dev mirror (`install=dev`, e.g. %LOCALAPPDATA%\laji-dev): the robocopy sync
    // lands repo `packs/` at the mirror ROOT, while the mirrored app has no
    // `resources/packs`. Fall back to the mirror root so the market still
    // resolves when the app is (re)opened from taskbar.
    const mirror = inferDevMirrorRoot(appRoot);
    if (mirror) push(path.join(mirror, "packs", "experts"));
    return out;
  }

  const repo = process.env.LAJI_DEV_REPO?.trim();
  if (repo) {
    push(path.join(repo, "packs", "experts"));
  }

  const devRoot = process.env.NERVE_DEV_ROOT?.trim();
  if (devRoot) {
    push(path.join(devRoot, "packs", "experts"));
  }

  push(path.join(appRoot, "..", "..", "packs", "experts"));

  let dir = appRoot;
  for (let i = 0; i < 8; i++) {
    push(path.join(dir, "packs", "experts"));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return out;
}

export function expertsMarketRoot(appRoot: string, packaged: boolean): string {
  for (const candidate of expertsMarketCandidates(appRoot, packaged)) {
    if (fs.existsSync(candidate)) return candidate;
  }
  const [first] = expertsMarketCandidates(appRoot, packaged);
  return first ?? path.join(appRoot, "..", "..", "packs", "experts");
}

export function listMarketExpertsFromRoots(roots: string[]): ExpertMarketEntry[] {
  const byId = new Map<string, ExpertMarketEntry>();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const entry of scanMarketRoot(root)) {
      if (!byId.has(entry.id)) byId.set(entry.id, entry);
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function scanMarketRoot(root: string): ExpertMarketEntry[] {
  const entries: ExpertMarketEntry[] = [];
  for (const name of fs.readdirSync(root).sort()) {
    const filePath = path.join(root, name);
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      const metaPath = path.join(filePath, EXPERT_METADATA_FILE);
      if (!fs.existsSync(metaPath)) continue;
      try {
        const { meta } = loadExpertPack(filePath);
        const team = resolveTeamSpec(meta);
        // Bundle summary is best-effort: a malformed `skills/` folder must show the pack
        // (the failure will surface with a precise message at install time), not hide it.
        let bundledSkills: { name: string; description?: string; description_i18n?: Record<string, string> }[] | undefined;
        let assetCount: number | undefined;
        let bundledBins: string[] | undefined;
        try {
          const bundles = readPackBundles(filePath);
          if (bundles.skills.length > 0) {
            bundledSkills = bundles.skills.map((s) => ({
              name: s.name,
              description: s.description === "" ? undefined : s.description,
              description_i18n: s.descriptionI18n,
            }));
          }
          if (bundles.assets.length > 0) assetCount = bundles.assets.length;
          if (bundles.bins.length > 0) bundledBins = bundles.bins.map((b) => b.rel);
        } catch {
          /* reported on install */
        }
        entries.push({
          id: meta.id,
          name: meta.name,
          description: meta.description,
          category: team ? "team" : "expert",
          path: filePath,
          catalog: "bundled",
          version: meta.version,
          preset: meta.preset,
          model: meta.model,
          tags: meta.tags,
          prompts: meta.prompts,
          kind: team ? "team" : undefined,
          members: team?.members.map((m) => ({
            id: m.id,
            name: m.name,
            name_i18n: m.name_i18n,
            profession: m.profession,
            profession_i18n: m.profession_i18n,
            role: m.role ?? "member",
            avatar: readPackAvatar(filePath, m.avatar) ?? undefined,
          })),
          routes: team ? resolveRouteCards(team.routes) : undefined,
          usageCount: meta.usageCount,
          domain: meta.domain,
          domain_i18n: meta.domain_i18n,
          profession: meta.profession,
          profession_i18n: meta.profession_i18n,
          author: meta.author,
          defaultPrompt: meta.defaultPrompt,
          defaultPrompt_i18n: meta.defaultPrompt_i18n,
          avatar: readPackAvatar(filePath, meta.avatar) ?? undefined,
          name_i18n: meta.name_i18n,
          description_i18n: meta.description_i18n,
          bundledSkills,
          assetCount,
          bundledBins,
          binNote: meta.binNote,
          binNote_i18n: meta.binNote_i18n,
        });
      } catch {
        /* skip invalid pack */
      }
      continue;
    }
    if (!name.endsWith(".md") || !stat.isFile()) continue;
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = parseExpert(raw);
      entries.push({
        id: parsed.front.id,
        name: parsed.front.name,
        description: parsed.front.description,
        category: "legacy",
        path: filePath,
        catalog: "bundled",
        preset: parsed.front.preset,
        model: parsed.front.model,
      });
    } catch {
      /* skip invalid legacy .md */
    }
  }
  return entries;
}

/** Read metadata for display without loading persona body. */
export function readMarketMetadata(packDir: string): ReturnType<typeof parseExpertMetadata> | null {
  const metaPath = path.join(packDir, EXPERT_METADATA_FILE);
  if (!fs.existsSync(metaPath)) return null;
  try {
    return parseExpertMetadata(fs.readFileSync(metaPath, "utf8"));
  } catch {
    return null;
  }
}
