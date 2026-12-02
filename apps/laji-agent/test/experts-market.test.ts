import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  expertsMarketCandidates,
  expertsMarketRoot,
  listMarketExpertsFromRoots,
} from "../src/main/experts-market";
import { parseExpertMetadata, validateExpertMetadata } from "../src/shared/expert-format";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const appRoot = path.join(repoRoot, "apps", "laji-agent");
const packsRoot = path.join(repoRoot, "packs", "experts");

describe("expertsMarketRoot", () => {
  const prev = process.env.LAJI_DEV_REPO;

  afterEach(() => {
    if (prev === undefined) delete process.env.LAJI_DEV_REPO;
    else process.env.LAJI_DEV_REPO = prev;
  });

  it("finds packs/experts relative to laji-agent app root in repo checkout", () => {
    expect(fs.existsSync(packsRoot)).toBe(true);
    expect(expertsMarketRoot(appRoot, false)).toBe(packsRoot);
  });

  it("uses LAJI_DEV_REPO when app runs from dev sync copy", () => {
    const fakeApp = path.join(os.tmpdir(), "laji-dev-fake", "apps", "laji-agent");
    process.env.LAJI_DEV_REPO = repoRoot;
    expect(expertsMarketRoot(fakeApp, false)).toBe(packsRoot);
  });

  it("falls back to the dev-mirror root packs in packaged install=dev mode", () => {
    // Regression: mirror apps (%LOCALAPPDATA%\laji-dev\apps\laji-agent) run with
    // packaged=true and have NO resources/packs; the repo sync lands packs at the
    // mirror ROOT. The market must fall back to <mirror>/packs/experts.
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "laji-mirror-"));
    const mirror = path.join(base, "laji-dev");
    const fakeAppRoot = path.join(mirror, "apps", "laji-agent");
    const mirrorPacks = path.join(mirror, "packs", "experts");
    fs.mkdirSync(mirrorPacks, { recursive: true });
    fs.mkdirSync(path.join(fakeAppRoot, "resources", "bin"), { recursive: true });

    const prevResources = (process as { resourcesPath?: string }).resourcesPath;
    try {
      (process as { resourcesPath?: string }).resourcesPath = path.join(fakeAppRoot, "resources");
      const candidates = expertsMarketCandidates(fakeAppRoot, true);
      expect(candidates[0]).toBe(path.resolve(path.join(fakeAppRoot, "resources", "packs", "experts")));
      expect(candidates).toContain(path.resolve(mirrorPacks));
      expect(expertsMarketRoot(fakeAppRoot, true)).toBe(path.resolve(mirrorPacks));
    } finally {
      (process as { resourcesPath?: string }).resourcesPath = prevResources;
      void fs.promises.rm(base, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("lists bundled experts including security-auditor", () => {
    process.env.LAJI_DEV_REPO = repoRoot;
    const roots = expertsMarketCandidates(appRoot, false).filter((r) => fs.existsSync(r));
    const experts = listMarketExpertsFromRoots(roots);
    expect(experts.length).toBeGreaterThanOrEqual(4);
    expect(experts.some((e) => e.id === "security-auditor")).toBe(true);
  });

  // v3 migration guardian: every bundled pack must carry the display/i18n
  // fields the UI reads (author / profession / defaultPrompt / domain_i18n /
  // localized tags & prompts). A pack regressing to bare v1 fields would still
  // load fine — only this assertion notices the card going bland again.
  it("ships every bundled pack with v3 display and i18n fields", () => {
    const dirs = fs.readdirSync(packsRoot, { withFileTypes: true }).filter((e) => e.isDirectory());
    expect(dirs.length).toBeGreaterThanOrEqual(25);
    const problems: string[] = [];
    for (const d of dirs) {
      const meta = parseExpertMetadata(fs.readFileSync(path.join(packsRoot, d.name, "metadata.json"), "utf8"));
      const pid = meta.id ?? d.name;
      if (!meta.author?.name) problems.push(`${pid}: author`);
      if (!meta.defaultPrompt) problems.push(`${pid}: defaultPrompt`);
      if (!meta.domain_i18n?.en) problems.push(`${pid}: domain_i18n`);
      if (!meta.name_i18n?.en) problems.push(`${pid}: name_i18n`);
      if (!meta.description_i18n?.en) problems.push(`${pid}: description_i18n`);
      if (meta.kind !== "team" && !meta.profession) problems.push(`${pid}: profession`);
      const firstTag = meta.tags?.[0];
      if (firstTag && typeof firstTag === "object" && !firstTag.i18n?.en) problems.push(`${pid}: tag i18n`);
      const firstPrompt = meta.prompts?.[0];
      if (firstPrompt && typeof firstPrompt === "object" && !firstPrompt.i18n?.en) problems.push(`${pid}: prompt i18n`);
      for (const mem of meta.members ?? []) {
        if (!mem.name_i18n?.en) problems.push(`${pid}/${mem.id}: member name_i18n`);
        if (mem.profession && !mem.profession_i18n?.en) problems.push(`${pid}/${mem.id}: member profession_i18n`);
      }
    }
    expect(problems).toEqual([]);
  });

  // "Highest standard" contract for built-in packs: each ships an avatar, at
  // least one bundled skill and asset, and bundled skill names stay globally
  // unique (two packs claiming the same skill name would make the second
  // install fail with a duplicate-name error). Teams keep the SIMPLE workflow
  // the user asked for (2026-10-03): routes carry `when` + `flow` only — no
  // machine-readable gates, so the detail page and the generated appendix stay
  // a plain member chain. (Templates still demonstrate gates as the full
  // standard; built-ins opt out on purpose.)
  it("ships every bundled pack at the full template standard", () => {
    const dirs = fs.readdirSync(packsRoot, { withFileTypes: true }).filter((e) => e.isDirectory());
    const skillOwners = new Map<string, string>();
    const problems: string[] = [];
    for (const d of dirs) {
      const dir = path.join(packsRoot, d.name);
      const meta = parseExpertMetadata(fs.readFileSync(path.join(dir, "metadata.json"), "utf8"));
      const pid = meta.id ?? d.name;

      if (!meta.avatar || !fs.existsSync(path.join(dir, meta.avatar))) problems.push(`${pid}: avatar`);
      for (const mem of meta.members ?? []) {
        if (mem.avatar && !fs.existsSync(path.join(dir, mem.avatar))) problems.push(`${pid}/${mem.id}: member avatar`);
      }

      const skillsDir = path.join(dir, "skills");
      const skillDirs = fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir) : [];
      if (skillDirs.length === 0) problems.push(`${pid}: no bundled skills`);
      for (const s of skillDirs) {
        const raw = fs.readFileSync(path.join(skillsDir, s, "SKILL.md"), "utf8");
        const name = /^name:\s*(\S+)/m.exec(raw)?.[1];
        if (!name) problems.push(`${pid}: skills/${s} front matter`);
        else if (skillOwners.has(name)) problems.push(`${pid}: skill "${name}" duplicates ${skillOwners.get(name)}`);
        else skillOwners.set(name, pid);
      }

      const assetsDir = path.join(dir, "assets");
      if (!fs.existsSync(assetsDir) || fs.readdirSync(assetsDir).length === 0) problems.push(`${pid}: no assets`);

      if (meta.kind === "team") {
        const gateCount = (meta.routes ?? []).reduce((n, r) => n + (r.gates?.length ?? 0), 0);
        if (gateCount > 0) problems.push(`${pid}: team must not carry gates (simple workflow)`);
        if ((meta.routes ?? []).length === 0) problems.push(`${pid}: team without routes`);
        if (!meta.assetsNote) problems.push(`${pid}: team without assetsNote`);
      }

      const err = validateExpertMetadata(meta, fs.readFileSync(path.join(dir, meta.files?.persona ?? "persona.md"), "utf8"));
      if (err) problems.push(`${pid}: validateExpertMetadata: ${err}`);
    }
    // Bundled skill names must also avoid the skillhub namespace.
    const hubDir = path.join(repoRoot, "packs", "skills");
    if (fs.existsSync(hubDir)) {
      for (const name of fs.readdirSync(hubDir)) {
        if (skillOwners.has(name)) problems.push(`skill "${name}" collides with skillhub`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("ships a valid verifier expert that can probe the renderer", () => {
    const dir = path.join(packsRoot, "verifier");
    const meta = parseExpertMetadata(fs.readFileSync(path.join(dir, "metadata.json"), "utf8"));
    const persona = fs.readFileSync(path.join(dir, "persona.md"), "utf8");

    expect(validateExpertMetadata(meta, persona)).toBeNull();
    expect(meta.id).toBe("verifier");
    // Deliberately NO `preset`: a preset name must exist in the user's
    // [[capabilities.presets]] or the run fails with "unknown preset", and a
    // read-only preset would strip app_probe/app_eval/app_input via tools_allow.
    // Narrowing is done by the explicit `tools` allowlist below instead.
    expect(meta.preset).toBeUndefined();
    expect(meta.mcp_servers).toEqual([]);
    // Runtime probing is what makes the verification independent.
    expect(meta.tools).toContain("builtin:app_probe");
    expect(meta.tools).toContain("builtin:app_input");
    expect(meta.tools).not.toContain("builtin:apply_patch");
    expect(meta.tools).not.toContain("builtin:write_file");
  });
});
