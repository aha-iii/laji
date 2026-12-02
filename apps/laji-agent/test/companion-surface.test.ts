import { describe, expect, it } from "vitest";

import {
  agentVisibleWorkspaces,
  isAgentVisibleSpacePath,
  isCompanionSpacePath,
  isWorkbenchPath,
} from "../src/shared/state";

// 目录名仍叫 Pet（桌宠的存档地）；被判定出来的**面**叫 companion。
const PET_ROOT = "C:\\Users\\u\\AppData\\Roaming\\Laji\\Pet";

describe("isCompanionSpacePath", () => {
  it("matches the pet space on both separators and trailing slashes", () => {
    expect(isCompanionSpacePath(PET_ROOT, PET_ROOT)).toBe(true);
    expect(isCompanionSpacePath("C:/Users/u/AppData/Roaming/Laji/Pet", PET_ROOT)).toBe(true);
    expect(isCompanionSpacePath("C:/Users/u/AppData/Roaming/Laji/Pet/", PET_ROOT)).toBe(true);
    expect(isCompanionSpacePath("c:/users/u/appdata/roaming/laji/pet", PET_ROOT)).toBe(true);
  });

  it("accepts one level of per-pet folder under the pet space", () => {
    // 每只桌宠一格：`Pet/<角色 id>` 也是伙伴空间（侧栏标题取末段 = 那只的名字）。
    expect(isCompanionSpacePath("C:/Users/u/AppData/Roaming/Laji/Pet/shenshen", PET_ROOT)).toBe(true);
    expect(isCompanionSpacePath("c:\\users\\u\\appdata\\roaming\\laji\\pet\\shenshen\\", PET_ROOT)).toBe(true);
  });

  it("does not hijack a user folder that merely ends in Pet", () => {
    expect(isCompanionSpacePath("D:/projects/pet", PET_ROOT)).toBe(false);
    expect(isCompanionSpacePath("D:/projects/PetStore/Pet", PET_ROOT)).toBe(false);
    expect(isCompanionSpacePath("C:/Users/u/AppData/Roaming/Laji/workbench", PET_ROOT)).toBe(false);
    expect(isWorkbenchPath("C:/Users/u/AppData/Roaming/Laji/Pet")).toBe(false);
  });

  it("stops at one level so paths inside a pet's folder stay ordinary files", () => {
    expect(isCompanionSpacePath("C:/Users/u/AppData/Roaming/Laji/Pet/inner/deeper", PET_ROOT)).toBe(false);
    expect(isCompanionSpacePath("C:/Users/u/AppData/Roaming/Laji/Pet/shenshen/.laji/paste/a.png", PET_ROOT)).toBe(false);
  });

  it("treats a missing workspace as not the companion space", () => {
    expect(isCompanionSpacePath(null, PET_ROOT)).toBe(false);
    expect(isCompanionSpacePath("", PET_ROOT)).toBe(false);
  });
});

describe("isAgentVisibleSpacePath", () => {
  const PET_SHEN = "C:\\Users\\u\\AppData\\Roaming\\Laji\\Pet\\shenshen";
  const PROJECT = "D:\\workspace\\proj";

  it("keeps ordinary workspaces in the Agent view", () => {
    expect(isAgentVisibleSpacePath(PROJECT, PET_ROOT, PROJECT)).toBe(true);
    expect(isAgentVisibleSpacePath(PROJECT, PET_ROOT, null)).toBe(true);
  });

  it("hides the pet space and its per-pet folders from the Agent view", () => {
    expect(isAgentVisibleSpacePath(PET_ROOT, PET_ROOT, PROJECT)).toBe(false);
    expect(isAgentVisibleSpacePath(PET_SHEN, PET_ROOT, PROJECT)).toBe(false);
    expect(isAgentVisibleSpacePath(PET_SHEN, PET_ROOT, null)).toBe(false);
    expect(isAgentVisibleSpacePath(null, PET_ROOT, PROJECT)).toBe(false);
  });

  it("keeps the pet space visible while the user is standing in it", () => {
    // 宠物带着一条会话跳进 Agent：留那一格，否则侧栏连「我在哪」都不显示。
    expect(isAgentVisibleSpacePath(PET_SHEN, PET_ROOT, PET_SHEN)).toBe(true);
    expect(isAgentVisibleSpacePath("c:/users/u/appdata/roaming/laji/pet/shenshen/", PET_ROOT, PET_SHEN)).toBe(true);
    // 同一个 Pet 根下的另一只不跟着露头。
    expect(isAgentVisibleSpacePath("C:/Users/u/AppData/Roaming/Laji/Pet/other", PET_ROOT, PET_SHEN)).toBe(false);
  });
});

describe("agentVisibleWorkspaces", () => {
  const ws = (path: string, name = "x") => ({ path, name, lastOpenedMs: 0 });

  it("drops pet spaces but keeps the user's own folders in order", () => {
    const list = [
      ws("C:/Users/u/AppData/Roaming/Laji/Pet"),
      ws("D:/workspace/proj"),
      ws("C:/Users/u/AppData/Roaming/Laji/Pet/shenshen"),
      ws("D:/workspace/other"),
    ];
    expect(agentVisibleWorkspaces(list, PET_ROOT, "D:/workspace/proj").map((w) => w.path)).toEqual([
      "D:/workspace/proj",
      "D:/workspace/other",
    ]);
  });

  it("keeps the pet space the user is currently in", () => {
    const list = [
      ws("D:/workspace/proj"),
      ws("C:/Users/u/AppData/Roaming/Laji/Pet/shenshen"),
    ];
    const shown = agentVisibleWorkspaces(list, PET_ROOT, "C:/Users/u/AppData/Roaming/Laji/Pet/shenshen");
    expect(shown.map((w) => w.path)).toEqual([
      "D:/workspace/proj",
      "C:/Users/u/AppData/Roaming/Laji/Pet/shenshen",
    ]);
  });
});
