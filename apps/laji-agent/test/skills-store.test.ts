import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SkillsStore } from "../src/main/skills-store";

const SKILL_MD = `---
name: upload-pack-test
description: Test skill pack upload with references directory.
---

# Upload test

See [references/extra.md](references/extra.md).
`;

let tmpConfig: string;
let tmpWorkspace: string;
let srcPack: string;
const prevConfig = process.env.LAJI_CONFIG_DIR;

beforeEach(() => {
  tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-skills-config-"));
  tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-skills-ws-"));
  process.env.LAJI_CONFIG_DIR = tmpConfig;

  srcPack = path.join(tmpConfig, "source-pack");
  fs.mkdirSync(path.join(srcPack, "references"), { recursive: true });
  fs.writeFileSync(path.join(srcPack, "SKILL.md"), SKILL_MD, "utf8");
  fs.writeFileSync(path.join(srcPack, "references", "extra.md"), "# Extra\n\ndetail\n", "utf8");
});

afterEach(() => {
  if (prevConfig === undefined) delete process.env.LAJI_CONFIG_DIR;
  else process.env.LAJI_CONFIG_DIR = prevConfig;
  fs.rmSync(tmpConfig, { recursive: true, force: true });
  fs.rmSync(tmpWorkspace, { recursive: true, force: true });
});

describe("SkillsStore.upload", () => {
  const store = () => new SkillsStore({ appRoot: path.join(__dirname, ".."), packaged: false });

  it("copies skill pack directory including references to global skills", () => {
    const res = store().upload(srcPack, "global", null);
    expect(res.name).toBe("upload-pack-test");
    expect(res.scope).toBe("global");
    expect(res.enabled).toBe(true);

    const destDir = path.join(tmpConfig, "skills", "upload-pack-test");
    expect(fs.existsSync(path.join(destDir, "SKILL.md"))).toBe(true);
    expect(fs.readFileSync(path.join(destDir, "references", "extra.md"), "utf8")).toContain("detail");
  });

  it("accepts SKILL.md file path and copies parent directory", () => {
    const skillFile = path.join(srcPack, "SKILL.md");
    store().upload(skillFile, "global", null);

    const destDir = path.join(tmpConfig, "skills", "upload-pack-test");
    expect(fs.existsSync(path.join(destDir, "references", "extra.md"))).toBe(true);
  });

  it("copies skill pack to workspace .laji/skills", () => {
    store().upload(srcPack, "workspace", tmpWorkspace);

    const destDir = path.join(tmpWorkspace, ".laji", "skills", "upload-pack-test");
    expect(fs.existsSync(path.join(destDir, "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(destDir, "references", "extra.md"))).toBe(true);
  });

  it("rejects directory without SKILL.md", () => {
    const emptyDir = path.join(tmpConfig, "empty-pack");
    fs.mkdirSync(emptyDir);
    expect(() => store().upload(emptyDir, "global", null)).toThrow(/missing SKILL\.md/i);
  });
});

describe("SkillsStore.packContents / readPackFile", () => {
  const store = () => new SkillsStore({ appRoot: path.join(__dirname, ".."), packaged: false });

  it("lists payload files per section and reads them back", async () => {
    store().upload(srcPack, "global", null);
    // market(false) scan may not see the installed copy, but resolvePackDir falls
    // through to the installed path — the same chain readMarketBody uses.
    const contents = await store().packContents("upload-pack-test", null);
    expect(contents.references).toEqual(["references/extra.md"]);
    expect(contents.scripts).toEqual([]);
    expect(contents.assets).toEqual([]);

    const text = await store().readPackFile("upload-pack-test", "references/extra.md", null);
    expect(text).toContain("detail");
    const body = await store().readPackFile("upload-pack-test", "SKILL.md", null);
    expect(body).toContain("# Upload test");
  });

  it("rejects paths that escape the pack or point outside the payload allowlist", async () => {
    store().upload(srcPack, "global", null);
    await expect(
      store().readPackFile("upload-pack-test", "../../secrets.txt", null),
    ).rejects.toThrow(/escapes the skill pack/);
    await expect(
      store().readPackFile("upload-pack-test", "some-other-file.txt", null),
    ).rejects.toThrow(/not a readable skill-pack file/);
  });

  it("returns empty sections for an unknown skill instead of throwing", async () => {
    const contents = await store().packContents("no-such-skill", null);
    expect(contents).toEqual({ references: [], scripts: [], assets: [] });
    await expect(store().readPackFile("no-such-skill", "SKILL.md", null)).rejects.toThrow(/not found/);
  });
});
