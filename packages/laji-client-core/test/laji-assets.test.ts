import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  daemonConfigPath,
  discoverSkills,
  globalExpertsDir,
  globalSkillsDir,
  lajiRoot,
  listComposerExperts,
  listComposerSkills,
  readSkillFrontMatter,
  skillsRegistryPath,
  workspaceSkillsDir,
} from "../src/shared/laji-assets";

const tmpDirs: string[] = [];

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-assets-"));
  tmpDirs.push(dir);
  return dir;
}

function writeSkill(dir: string, name: string, front: { name?: string; description?: string }): void {
  const skillDir = path.join(dir, name);
  fs.mkdirSync(skillDir, { recursive: true });
  const lines = ["---"];
  if (front.name !== undefined) lines.push(`name: ${front.name}`);
  if (front.description !== undefined) lines.push(`description: ${front.description}`);
  lines.push("---", "", "# Body", "");
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), lines.join("\n"), "utf8");
}

function writeExpert(root: string, fileName: string, front: Record<string, string>): void {
  const dir = globalExpertsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const lines = ["---", ...Object.entries(front).map(([k, v]) => `${k}: ${v}`), "---", "", "# Persona", ""];
  fs.writeFileSync(path.join(dir, fileName), lines.join("\n"), "utf8");
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("lajiRoot", () => {
  it("honours LAJI_CONFIG_DIR then LAJI_DATA_DIR", () => {
    expect(lajiRoot({ LAJI_CONFIG_DIR: "C:\\cfg" }, "win32")).toBe("C:\\cfg");
    expect(lajiRoot({ LAJI_DATA_DIR: "C:\\data" }, "win32")).toBe("C:\\data");
  });

  it("falls back to %LOCALAPPDATA%\\laji on Windows (never HOME)", () => {
    expect(lajiRoot({ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, "win32")).toBe(
      path.join("C:\\Users\\me\\AppData\\Local", "laji"),
    );
    expect(lajiRoot({}, "win32")).toBe(path.join(os.tmpdir(), "laji"));
  });

  it("falls back to ~/.local/share/laji elsewhere", () => {
    expect(lajiRoot({}, "linux", "/home/me")).toBe(path.join("/home/me", ".local", "share", "laji"));
  });

  it("puts config.toml at the same root", () => {
    expect(daemonConfigPath({ LAJI_CONFIG_DIR: "/cfg" }, "linux", "/home/me")).toBe(path.join("/cfg", "config.toml"));
  });
});

describe("readSkillFrontMatter", () => {
  it("reads name and description", () => {
    expect(readSkillFrontMatter("---\nname: demo\ndescription: hi\n---\n# x\n")).toEqual({
      name: "demo",
      description: "hi",
    });
  });

  it("folds block scalars instead of returning the marker", () => {
    const raw = "---\nname: demo\ndescription: >-\n  line one\n  line two\n---\n";
    expect(readSkillFrontMatter(raw)?.description).toBe("line one line two");
  });

  it("returns null without a name", () => {
    expect(readSkillFrontMatter("---\ndescription: hi\n---\n")).toBeNull();
    expect(readSkillFrontMatter("# no front matter\n")).toBeNull();
  });
});

describe("discoverSkills", () => {
  it("reads workspace skills from <ws>/.laji/skills", () => {
    const root = tmp();
    const ws = tmp();
    writeSkill(workspaceSkillsDir(ws), "ws-skill", { name: "ws-skill", description: "workspace" });
    const found = discoverSkills({ workspaceRoot: ws, root });
    expect(found.map((s) => [s.name, s.scope])).toEqual([["ws-skill", "workspace"]]);
  });

  it("ignores <ws>/.cursor/skills (the engine does too)", () => {
    const root = tmp();
    const ws = tmp();
    writeSkill(path.join(ws, ".cursor", "skills"), "cursor-only", { name: "cursor-only", description: "x" });
    expect(discoverSkills({ workspaceRoot: ws, root })).toEqual([]);
  });

  it("lets a workspace skill shadow the global copy of the same name", () => {
    const root = tmp();
    const ws = tmp();
    writeSkill(globalSkillsDir(root), "shared", { name: "shared", description: "global copy" });
    writeSkill(workspaceSkillsDir(ws), "shared", { name: "shared", description: "workspace copy" });
    writeSkill(globalSkillsDir(root), "only-global", { name: "only-global", description: "global" });
    const found = discoverSkills({ workspaceRoot: ws, root });
    expect(found.map((s) => [s.name, s.scope, s.description])).toEqual([
      ["only-global", "global", "global"],
      ["shared", "workspace", "workspace copy"],
    ]);
  });

  it("skips skills disabled in skills-registry.json", () => {
    const root = tmp();
    const ws = tmp();
    writeSkill(workspaceSkillsDir(ws), "off", { name: "off", description: "disabled" });
    fs.writeFileSync(
      skillsRegistryPath(root),
      JSON.stringify({ overrides: { "workspace:off": { enabled: false } }, installed: {} }),
      "utf8",
    );
    expect(discoverSkills({ workspaceRoot: ws, root })).toEqual([]);
    expect(discoverSkills({ workspaceRoot: ws, root, includeDisabled: true }).map((s) => s.name)).toEqual(["off"]);
  });

  it("drops skills the model could never see (no description)", () => {
    const root = tmp();
    const ws = tmp();
    writeSkill(workspaceSkillsDir(ws), "no-desc", { name: "no-desc" });
    expect(discoverSkills({ workspaceRoot: ws, root })).toEqual([]);
  });

  it("keeps a skill whose registry entry only disables another name", () => {
    const root = tmp();
    const ws = tmp();
    writeSkill(globalSkillsDir(root), "g", { name: "g", description: "d" });
    fs.writeFileSync(skillsRegistryPath(root), JSON.stringify({ overrides: { "global:other": { enabled: false } } }), "utf8");
    expect(listComposerSkills({ workspaceRoot: ws, root }).map((s) => s.name)).toEqual(["g"]);
  });
});

describe("listComposerExperts", () => {
  it("lists installed experts, hides team members, reads the enabled set", () => {
    const root = tmp();
    writeExpert(root, "software-developer.md", {
      id: "software-developer",
      name: "Software Developer",
      description: "ships code",
    });
    writeExpert(root, "squad.md", { id: "squad", name: "Squad", description: "a team", kind: "team" });
    writeExpert(root, "member.md", { id: "member", name: "Member", description: "hidden", team: "squad" });
    fs.writeFileSync(
      path.join(root, "experts-registry.json"),
      JSON.stringify({ enabledIds: ["software-developer"] }),
      "utf8",
    );
    const { experts, enabledIds } = listComposerExperts({ root });
    expect(experts.map((e) => [e.id, e.kind])).toEqual([
      ["software-developer", "expert"],
      ["squad", "team"],
    ]);
    expect(enabledIds).toEqual(["software-developer"]);
  });

  it("returns an empty catalog for a machine with no experts directory", () => {
    expect(listComposerExperts({ root: tmp() })).toEqual({ experts: [], enabledIds: [] });
  });
});
