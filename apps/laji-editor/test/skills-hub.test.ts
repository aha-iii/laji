import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  SkillHub,
  mergeMarketEntries,
  marketCatalogKind,
  parseCatalogDoc,
  skillHubCatalogCachePath,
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
    expect(hub.catalogUrl()).toBe(pathToFileURL(catalogPath).href);

    const { status, entries } = await hub.loadCatalog(true);
    expect(status.ok).toBe(true);
    expect(entries.length).toBeGreaterThanOrEqual(24);
    expect(entries.some((s) => s.id === "docx-authoring" && s.publisher === "Laji")).toBe(true);
    expect(entries.some((s) => s.id === "slide-deck" && s.publisher === "Laji")).toBe(true);
    expect(fs.existsSync(skillHubCatalogCachePath())).toBe(true);
  });
});
