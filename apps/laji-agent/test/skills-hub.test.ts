import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  SkillHub,
  listSkillHubSources,
  mergeMarketEntries,
  marketCatalogKind,
  parseCatalogDoc,
  resolveDefaultCatalogUrl,
  skillHubCatalogCachePathFor,
  skillHubPackCacheDir,
  writeSkillHubSources,
} from "../src/main/skills-hub";
import { listMarketSkillsFromRoots } from "../src/main/skills-market";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const catalogPath = path.join(repoRoot, "packs", "skillhub", "index.json");
const packsRoot = path.join(repoRoot, "packs", "skills");

describe("parseCatalogDoc", () => {
  it("parses skillhub index.json", () => {
    const text = fs.readFileSync(catalogPath, "utf8");
    const doc = parseCatalogDoc(text);
    expect(doc.skills.length).toBeGreaterThanOrEqual(24);
    expect(doc.skills.some((s) => s.id === "slide-deck")).toBe(true);
  });
});

describe("mergeMarketEntries", () => {
  it("remote metadata overrides bundled id", () => {
    const bundled = listMarketSkillsFromRoots([packsRoot]);
    const remote = bundled.map((b) => ({
      ...b,
      catalog: "remote" as const,
      description: "remote description",
      dir: "",
      path: "",
    }));
    const merged = mergeMarketEntries(bundled, remote);
    const wsl = merged.find((s) => s.id === "slide-deck");
    expect(wsl?.description).toBe("remote description");
    expect(wsl?.catalog).toBe("remote");
    expect(wsl?.dir).toContain("slide-deck");
  });

  it("reports mixed catalog when both sources present", () => {
    const bundled = listMarketSkillsFromRoots([packsRoot]);
    const remote = bundled.slice(0, 2).map((b) => ({ ...b, catalog: "remote" as const, dir: "", path: "" }));
    expect(marketCatalogKind(bundled, remote)).toBe("mixed");
  });
});

describe("SkillHub.loadCatalog", () => {
  const prevRepo = process.env.LAJI_DEV_REPO;
  const prevUrl = process.env.NERVE_SKILLHUB_CATALOG_URL;
  const prevConfig = process.env.LAJI_CONFIG_DIR;

  afterEach(() => {
    if (prevRepo === undefined) delete process.env.LAJI_DEV_REPO;
    else process.env.LAJI_DEV_REPO = prevRepo;
    if (prevUrl === undefined) delete process.env.NERVE_SKILLHUB_CATALOG_URL;
    else process.env.NERVE_SKILLHUB_CATALOG_URL = prevUrl;
    if (prevConfig === undefined) delete process.env.LAJI_CONFIG_DIR;
    else process.env.LAJI_CONFIG_DIR = prevConfig;
  });

  it("loads catalog from file URL in dev repo", async () => {
    const tmpConfig = path.join(os.tmpdir(), `nerve-skillhub-test-${Date.now()}`);
    process.env.LAJI_CONFIG_DIR = tmpConfig;
    process.env.LAJI_DEV_REPO = repoRoot;
    delete process.env.NERVE_SKILLHUB_CATALOG_URL;

    const hub = new SkillHub({ appRoot: path.join(repoRoot, "apps", "desktop"), packaged: false });
    expect(resolveDefaultCatalogUrl({ appRoot: path.join(repoRoot, "apps", "desktop"), packaged: false })).toBe(
      pathToFileURL(catalogPath).href,
    );

    const { status, entries } = await hub.loadCatalog(true);
    expect(status.ok).toBe(true);
    expect(entries.length).toBeGreaterThanOrEqual(24);
    expect(entries.some((s) => s.id === "docx-authoring" && s.publisher === "Laji")).toBe(true);
    expect(entries.some((s) => s.id === "slide-deck" && s.publisher === "Laji")).toBe(true);
    expect(fs.existsSync(skillHubCatalogCachePathFor(pathToFileURL(catalogPath).href))).toBe(true);
    // Every entry is tagged with the source it came from (official here).
    expect(entries.every((s) => s.source === "SkillHub")).toBe(true);
  });

  it("merges custom sources in list order with the official source as fallback", async () => {
    const tmpConfig = path.join(os.tmpdir(), `nerve-skillhub-src-${Date.now()}`);
    const hubRoot = path.join(tmpConfig, "hub");
    fs.mkdirSync(path.join(hubRoot, "team-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(hubRoot, "index.json"),
      JSON.stringify({
        version: 1,
        skills: [
          {
            id: "brainstorming",
            name: "brainstorming",
            description: "team mirror overrides official",
            category: "workflow",
            version: "9.9.9",
            install: { type: "raw", baseUrl: pathToFileURL(path.join(hubRoot, "team-skill")).href, files: ["SKILL.md"] },
          },
          {
            id: "team-only",
            name: "team-only",
            description: "only in the team source",
            category: "devops",
            version: "1.0.0",
            install: { type: "raw", baseUrl: pathToFileURL(path.join(hubRoot, "team-skill")).href, files: ["SKILL.md"] },
          },
        ],
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(hubRoot, "team-skill", "SKILL.md"), "---\nname: team-skill\n---\nhello\n", "utf8");

    process.env.LAJI_CONFIG_DIR = tmpConfig;
    process.env.LAJI_DEV_REPO = repoRoot;
    delete process.env.NERVE_SKILLHUB_CATALOG_URL;

    writeSkillHubSources([{ name: "团队源", url: pathToFileURL(path.join(hubRoot, "index.json")).href, enabled: true }]);
    const opts = { appRoot: path.join(repoRoot, "apps", "desktop"), packaged: false };
    const sources = listSkillHubSources(opts);
    // User source first (priority), official appended last as fallback.
    expect(sources.map((s) => s.name)).toEqual(["团队源", "SkillHub"]);
    expect(sources[1]?.builtin).toBe(true);

    const hub = new SkillHub(opts);
    const { entries } = await hub.loadCatalog(true);
    // First source wins the id conflict, and keeps its own install plan.
    const brainstorm = entries.find((s) => s.id === "brainstorming");
    expect(brainstorm?.source).toBe("团队源");
    expect(brainstorm?.version).toBe("9.9.9");
    expect(entries.some((s) => s.id === "team-only" && s.source === "团队源")).toBe(true);
    // Official rows still come through as fallback.
    expect(entries.some((s) => s.id === "slide-deck" && s.source === "SkillHub")).toBe(true);

    // file:// raw packs materialize via fs copy — no network involved.
    const dir = await hub.materializePack("team-only", hub.getInstallSpec("team-only"), new Map());
    expect(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8")).toContain("hello");
    expect(fs.existsSync(skillHubPackCacheDir("team-only", "1.0.0"))).toBe(true);
  });
});
