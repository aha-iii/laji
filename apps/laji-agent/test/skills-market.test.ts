import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  listMarketSkillsFromRoots,
  skillsMarketCandidates,
  skillsMarketRoot,
} from "../src/main/skills-market";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const appRoot = path.join(repoRoot, "apps", "desktop");
const packsRoot = path.join(repoRoot, "packs", "skills");

describe("skillsMarketRoot", () => {
  const prev = process.env.LAJI_DEV_REPO;

  afterEach(() => {
    if (prev === undefined) delete process.env.LAJI_DEV_REPO;
    else process.env.LAJI_DEV_REPO = prev;
  });

  it("finds packs/skills relative to app root in repo checkout", () => {
    expect(fs.existsSync(packsRoot)).toBe(true);
    expect(skillsMarketRoot(appRoot, false)).toBe(packsRoot);
  });

  it("uses LAJI_DEV_REPO when app runs from dev sync copy", () => {
    const fakeApp = path.join(os.tmpdir(), "laji-dev-fake", "apps", "desktop");
    process.env.LAJI_DEV_REPO = repoRoot;
    expect(skillsMarketRoot(fakeApp, false)).toBe(packsRoot);
  });

  it("lists bundled skills from dev repo path", () => {
    process.env.LAJI_DEV_REPO = repoRoot;
    const fakeApp = path.join(os.tmpdir(), "laji-dev-fake", "apps", "desktop");
    const roots = skillsMarketCandidates(fakeApp, false).filter((r) => fs.existsSync(r));
    const skills = listMarketSkillsFromRoots(roots);
    expect(skills.length).toBeGreaterThanOrEqual(6);
    expect(skills.some((s) => s.id === "slide-deck")).toBe(true);
  });
});
