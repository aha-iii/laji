import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { listBundledPluginPacks, pluginPackCandidates, pluginPackRoot } from "../src/main/plugin-market";

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const appRoot = path.join(repoRoot, "apps", "desktop");
const packsRoot = path.join(repoRoot, "packs", "plugins");

describe("pluginPackRoot", () => {
  const prev = process.env.LAJI_DEV_REPO;

  afterEach(() => {
    if (prev === undefined) delete process.env.LAJI_DEV_REPO;
    else process.env.LAJI_DEV_REPO = prev;
  });

  it("finds packs/plugins relative to app root in repo checkout", () => {
    expect(fs.existsSync(packsRoot)).toBe(true);
    expect(pluginPackRoot(appRoot, false)).toBe(packsRoot);
  });

  it("uses LAJI_DEV_REPO when app runs from dev sync copy", () => {
    const fakeApp = path.join(os.tmpdir(), "laji-dev-fake", "apps", "desktop");
    process.env.LAJI_DEV_REPO = repoRoot;
    expect(pluginPackRoot(fakeApp, false)).toBe(packsRoot);
  });

  it("no longer ships the demo bundle", () => {
    process.env.LAJI_DEV_REPO = repoRoot;
    const fakeApp = path.join(os.tmpdir(), "laji-dev-fake", "apps", "desktop");
    const roots = pluginPackCandidates(fakeApp, false).filter((r) => fs.existsSync(r));
    const packs = listBundledPluginPacks(roots);
    expect(packs.has("com.nerve.demo-assistant")).toBe(false);
  });
});
