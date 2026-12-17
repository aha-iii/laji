import { describe, expect, it } from "vitest";

import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  resolveTheme,
  setInstalledPackSkins,
  settingsRequireDaemonRestart,
  settingsRequireRuntimeRestart,
  toModelSettings,
} from "../src/shared/settings";
import { patchRuntimeBudget } from "../src/shared/runtime-config";
import {
  MAX_RECENT_WORKSPACES,
  addRecentWorkspace,
  dismissTaskKey,
  ensureWorkbenchInRecents,
  normalizePersistedState,
  parseAppPersistedState,
  parsePersistedState,
  composerToolSelection,
  migrateTaskToolSelection,
  patchTaskToolSelection,
  removeRecentWorkspace,
  removeTaskArchived,
  removeTaskPinned,
  reorderRecentWorkspaces,
  serializeAppState,
  serializeState,
  setTaskArchived,
  setTaskPinned,
  workspaceName,
  workspaceToolDefaults,
} from "../src/shared/state";

describe("settings normalisation", () => {
  it("falls back to defaults for missing and malformed fields", () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings("nope")).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ defaultMode: "yolo", theme: "neon", locale: "de" })).toEqual(DEFAULT_SETTINGS);
  });

  it("keeps valid values, trims strings and ignores legacy model fields", () => {
    const s = normalizeSettings({
      provider: "  anthropic ",
      modelId: " claude-sonnet-4-5 ",
      baseUrl: " https://gw.local ",
      presets: ["openai_compatible/gpt-4o-mini", "", "  ", 7],
      defaultMode: "plan",
      daemonPath: " /usr/local/bin/laji ",
      autoStartDaemon: false,
      theme: "light",
      locale: "en",
    });
    expect(s.models.length).toBeGreaterThan(0);
    expect(s.provider).toBe("");
    expect(s.defaultMode).toBe("plan");
    expect(s.daemonPath).toBe("/usr/local/bin/laji");
    expect(s.autoStartDaemon).toBe(false);
    expect(s.theme).toBe("light");
    expect(s.locale).toBe("en");
  });

  it("keeps an explicit empty models list (user removed all profiles)", () => {
    expect(normalizeSettings({ models: [] }).models).toEqual([]);
  });

  it("toModelSettings maps userModels from desktop settings", () => {
    const s = normalizeSettings({
      models: [{ id: "anthropic", presetId: "anthropic", modelId: "claude", baseUrl: "u", enabled: true }],
    });
    expect(toModelSettings(s)).toEqual({
      provider: "",
      modelId: "",
      baseUrl: "",
      presets: [],
      userModels: [{ id: "anthropic", presetId: "anthropic", modelId: "claude", baseUrl: "u", enabled: true }],
    });
  });

  it("always uses laji uiStyle on desktop", () => {
    expect(normalizeSettings({ uiStyle: "cursor" }).uiStyle).toBe("laji");
    expect(normalizeSettings({ uiStyle: "bogus" }).uiStyle).toBe("laji");
  });

  it("keeps only shipped workbench skins and falls back for unknown ones", () => {
    expect(normalizeSettings({ workbenchSkin: "afterglow" }).workbenchSkin).toBe("afterglow");
    expect(normalizeSettings({ workbenchSkin: "afterglow", workbenchSkinAccent: "lagoon" }).workbenchSkinAccent).toBe("lagoon");
    expect(normalizeSettings({}).workbenchSkin).toBe("default");
    expect(normalizeSettings({ workbenchSkin: "default" }).workbenchSkin).toBe("default");
    expect(normalizeSettings({ workbenchSkin: "terminal" }).workbenchSkin).toBe("terminal");
    // 已删除的 console 皮肤按未知值回落，旧设置不残留死值
    expect(normalizeSettings({ workbenchSkin: "console" }).workbenchSkin).toBe("default");
    // 纸墨（paper）已下线，旧设置同样回落
    expect(normalizeSettings({ workbenchSkin: "paper" }).workbenchSkin).toBe("default");
    // mystic / food 已从内置摘除（改为皮肤包分发）：未安装时按未知值回落
    expect(normalizeSettings({ workbenchSkin: "mystic" }).workbenchSkin).toBe("default");
    expect(normalizeSettings({ workbenchSkin: "food" }).workbenchSkin).toBe("default");
    expect(normalizeSettings({ workbenchSkin: "bogus" }).workbenchSkin).toBe("default");
  });

  it("normalizes Afterglow effects and retains a selected video wallpaper", () => {
    const settings = normalizeSettings({
      afterglow: { scene: "orbit", glass: 120, tint: 200, blur: -4, motion: false, companion: true },
      workbenchWallpaper: "晚霞.webm",
    });
    expect(settings.afterglow).toEqual({ scene: "orbit", glass: 100, tint: 100, blur: 0, motion: false, dock: true });
    expect(normalizeSettings({ afterglow: { scene: "unknown" } }).afterglow.scene).toBe("ribbons");
    expect(settings.workbenchWallpaper).toBe("晚霞.webm");
  });

  it("accepts installed skin-pack ids and rejects uninstalled ones", () => {
    const packId = "tianjige-pack-test";
    // 未安装：包形状的 id 也回落 default（防止卸载后的残留设置卡在空皮肤上）
    expect(normalizeSettings({ workbenchSkin: packId }).workbenchSkin).toBe("default");
    setInstalledPackSkins([{ id: packId, accents: ["gold"] }]);
    try {
      expect(normalizeSettings({ workbenchSkin: packId }).workbenchSkin).toBe(packId);
      // 包声明的配色变体放行
      expect(normalizeSettings({ workbenchSkin: packId, workbenchSkinAccent: "gold" }).workbenchSkinAccent).toBe("gold");
      // 非法 id（路径穿越形状）永远不放行
      setInstalledPackSkins([{ id: "../evil", accents: [] }]);
      expect(normalizeSettings({ workbenchSkin: "../evil" }).workbenchSkin).toBe("default");
    } finally {
      setInstalledPackSkins([]);
    }
  });

  it("settingsRequireDaemonRestart is false for appearance-only changes", () => {
    const base = { ...DEFAULT_SETTINGS };
    expect(settingsRequireDaemonRestart(base, { ...base, theme: "dark" })).toBe(false);
    expect(settingsRequireDaemonRestart(base, { ...base, locale: "en" })).toBe(false);
    expect(settingsRequireDaemonRestart(base, { ...base, minimizeToTray: true })).toBe(false);
    expect(settingsRequireDaemonRestart(base, { ...base, tabCompletion: false })).toBe(false);
    expect(settingsRequireDaemonRestart(base, { ...base, defaultMode: "plan" })).toBe(false);
  });

  it("settingsRequireDaemonRestart is true when daemon path or model config changes", () => {
    const base = { ...DEFAULT_SETTINGS };
    expect(settingsRequireDaemonRestart(base, { ...base, daemonPath: "/other/lajid" })).toBe(true);
    expect(settingsRequireDaemonRestart(base, { ...base, autoStartDaemon: false })).toBe(false);
    expect(
      settingsRequireDaemonRestart(base, {
        ...base,
        models: [{ id: "m1", presetId: "openai_compatible", modelId: "gpt-4o", baseUrl: "", enabled: true }],
      }),
    ).toBe(true);
    expect(settingsRequireDaemonRestart(base, { ...base, disabledDaemonProfiles: ["anthropic"] })).toBe(true);
  });

  it("clamps run budgets and restarts the engine only for subagent limits", () => {
    expect(normalizeSettings({ maxWallSeconds: 0 }).maxWallSeconds).toBe(1);
    expect(normalizeSettings({ maxToolCalls: "x" }).maxToolCalls).toBe(5000);
    expect(normalizeSettings({ maxToolCalls: 12.4 }).maxToolCalls).toBe(12);
    const base = { ...DEFAULT_SETTINGS };
    expect(settingsRequireRuntimeRestart(base, { ...base, maxWallSeconds: 1200 })).toBe(false);
    expect(settingsRequireRuntimeRestart(base, { ...base, subagentMaxTurns: 8 })).toBe(true);
    expect(settingsRequireRuntimeRestart(base, { ...base, subagentMaxWallSeconds: 1200 })).toBe(true);
    expect(settingsRequireRuntimeRestart(base, { ...base, subagentMaxOutputTokens: 4096 })).toBe(true);
    expect(settingsRequireRuntimeRestart(base, { ...base, maxSubagentDepth: 3 })).toBe(true);
    expect(settingsRequireRuntimeRestart(base, { ...base, maxDetachedSubagentsPerParent: 8 })).toBe(true);
    expect(settingsRequireDaemonRestart(base, { ...base, subagentMaxToolCalls: 40 })).toBe(false);
    expect(normalizeSettings({ subagentMaxWallSeconds: -5 }).subagentMaxWallSeconds).toBe(0);
    expect(normalizeSettings({ subagentMaxWallSeconds: "x" }).subagentMaxWallSeconds).toBe(600);
    expect(normalizeSettings({ subagentMaxOutputTokens: 0 }).subagentMaxOutputTokens).toBe(1);
    expect(normalizeSettings({ subagentMaxOutputTokens: "x" }).subagentMaxOutputTokens).toBe(8192);
    expect(normalizeSettings({ maxSubagentDepth: -1 }).maxSubagentDepth).toBe(0);
    expect(normalizeSettings({ maxDetachedSubagentsPerParent: "x" }).maxDetachedSubagentsPerParent).toBe(4);
  });

  it("patches only the [runtime] subagent keys", () => {
    const source = "[model]\nname = \"a\"\n\n[runtime]\nmax_parallel_tools = 2\nsubagent_max_turns = 15\n\n[runtime.stream]\nmax_event_bytes = 1\n";
    const next = patchRuntimeBudget(source, { turns: 9, toolCalls: 40, wallSeconds: 240, outputTokens: 4096, depth: 3, detachedPerParent: 2 });
    expect(next).toContain("subagent_max_turns = 9");
    expect(next).toContain("subagent_max_tool_calls = 40");
    expect(next).toContain("subagent_max_wall_seconds = 240");
    expect(next).toContain("subagent_max_output_tokens = 4096");
    expect(next).toContain("max_subagent_depth = 3");
    expect(next).toContain("max_detached_subagents_per_parent = 2");
    expect(next).toContain("max_parallel_tools = 2");
    expect(next).toContain("[runtime.stream]");
    expect(next.indexOf("[runtime.stream]")).toBeGreaterThan(next.indexOf("subagent_max_tool_calls = 40"));
    expect(next.indexOf("[runtime.stream]")).toBeGreaterThan(next.indexOf("max_detached_subagents_per_parent = 2"));
    expect(patchRuntimeBudget("", { turns: 3, toolCalls: 4, wallSeconds: 600, outputTokens: 8192, depth: 2, detachedPerParent: 4 })).toBe(
      "[runtime]\nsubagent_max_turns = 3\nsubagent_max_tool_calls = 4\nsubagent_max_wall_seconds = 600\nsubagent_max_output_tokens = 8192\nmax_subagent_depth = 2\nmax_detached_subagents_per_parent = 4\n",
    );
  });

  it("resolves the theme against the OS colour scheme", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
    expect(resolveTheme("light", true)).toBe("light");
  });
});

describe("persisted state", () => {
  it("returns defaults for absent, empty and malformed files", () => {
    expect(parsePersistedState(null).recentWorkspaces).toEqual([]);
    expect(parsePersistedState("").currentWorkspace).toBeNull();
    expect(parsePersistedState("{not json").settings).toEqual(DEFAULT_SETTINGS);
    expect(normalizePersistedState([]).recentWorkspaces).toEqual([]);
  });

  it("drops a current workspace that is not in the recents list", () => {
    const state = normalizePersistedState({
      recentWorkspaces: [{ path: "/a", name: "a", lastOpenedMs: 1 }],
      currentWorkspace: "/b",
    });
    expect(state.currentWorkspace).toBeNull();
    const kept = normalizePersistedState({ recentWorkspaces: [{ path: "/a" }], currentWorkspace: "/a" });
    expect(kept.currentWorkspace).toBe("/a");
    expect(kept.recentWorkspaces[0]?.name).toBe("a");
  });

  it("keeps only well-formed session entries", () => {
    const state = normalizePersistedState({
      sessions: { "/a": { mode: "auto", modelId: "x/y", parentRunId: "r1" }, "/b": { mode: "bogus", parentRunId: "" }, "/c": 5 },
    });
    expect(state.sessions["/a"]).toEqual({
      mode: "auto",
      toolSurface: null,
      modelId: "x/y",
      parentRunId: "r1",
      selectedSessionRootRunId: null,
    });
    expect(state.sessions["/b"]).toEqual({
      mode: null,
      toolSurface: null,
      modelId: null,
      parentRunId: null,
      selectedSessionRootRunId: null,
    });
    expect(state.sessions["/c"]).toBeUndefined();
  });

  it("survives a serialize / parse round trip (legacy combined blob)", () => {
    const original = normalizePersistedState({
      settings: { provider: "anthropic" },
      recentWorkspaces: [{ path: "/w/one", name: "one", lastOpenedMs: 5 }],
      currentWorkspace: "/w/one",
      sessions: { "/w/one": { mode: "plan", modelId: null, parentRunId: "r9" } },
      dismissedTaskKeys: ["/w/one\0r9"],
      panelWidth: 520,
    });
    expect(parsePersistedState(serializeState(original))).toEqual(original);
  });

  it("survives app-state serialize / parse without embedded settings", () => {
    const original = normalizePersistedState({
      settings: {},
      recentWorkspaces: [{ path: "/w/one", name: "one", lastOpenedMs: 5 }],
      currentWorkspace: "/w/one",
    });
    const { settings: _s, ...app } = original;
    expect(parseAppPersistedState(serializeAppState(app))).toEqual(app);
  });

  it("keeps dismissed task keys and caps the list", () => {
    let keys = dismissTaskKey([], "/w/a\0r1");
    keys = dismissTaskKey(keys, "/w/b\0r2");
    expect(keys).toEqual(["/w/a\0r1", "/w/b\0r2"]);
    expect(dismissTaskKey(keys, "/w/a\0r1")).toEqual(["/w/b\0r2", "/w/a\0r1"]);
    expect(dismissTaskKey([], "bad")).toEqual([]);
  });
});

describe("recent workspaces", () => {
  it("re-opening keeps the folder's position but bumps lastOpenedMs", () => {
    let list = addRecentWorkspace([], "/w/a", 1);
    list = addRecentWorkspace(list, "/w/b", 2);
    expect(list.map((r) => r.path)).toEqual(["/w/b", "/w/a"]);
    list = addRecentWorkspace(list, "/w/a", 3);
    expect(list.map((r) => r.path)).toEqual(["/w/b", "/w/a"]);
    expect(list[1]?.lastOpenedMs).toBe(3);
    expect(list[0]?.lastOpenedMs).toBe(2);
  });

  it("inserts new folders at the top", () => {
    let list = addRecentWorkspace([], "/w/a", 1);
    list = addRecentWorkspace(list, "/w/b", 2);
    expect(list.map((r) => r.path)).toEqual(["/w/b", "/w/a"]);
  });

  it("pins workbench first via ensureWorkbenchInRecents", () => {
    let list = addRecentWorkspace([], "/w/a", 1);
    list = addRecentWorkspace(list, "/w/b", 2);
    list = ensureWorkbenchInRecents(list, "/w/workbench", 0);
    expect(list[0]?.kind).toBe("workbench");
    expect(list.map((r) => r.path)).toEqual(["/w/workbench", "/w/a", "/w/b"]);
  });

  it("reorders folders while keeping workbench first", () => {
    let list = ensureWorkbenchInRecents([], "/w/wb", 0);
    list = addRecentWorkspace(list, "/w/a", 1);
    list = addRecentWorkspace(list, "/w/b", 2);
    list = reorderRecentWorkspaces(list, ["/w/b", "/w/a"]);
    expect(list.map((r) => r.path)).toEqual(["/w/wb", "/w/b", "/w/a"]);
  });

  it("cannot remove workbench from recents", () => {
    const list = ensureWorkbenchInRecents([], "/w/wb", 0);
    expect(removeRecentWorkspace(list, "/w/wb")).toEqual(list);
  });

  it("caps the list length", () => {
    let list = ensureWorkbenchInRecents([], "/w/wb", 0);
    for (let i = 0; i < MAX_RECENT_WORKSPACES + 5; i += 1) list = addRecentWorkspace(list, `/w/${i}`, i);
    expect(list).toHaveLength(MAX_RECENT_WORKSPACES);
    expect(list[0]?.kind).toBe("workbench");
    // The just-added entry must survive the cap, otherwise `currentWorkspace` points
    // at a path that is no longer in the list and the sidebar falls back to Workbench.
    expect(list.find((r) => r.path === `/w/${MAX_RECENT_WORKSPACES + 4}`)).toBeDefined();
  });

  it("removes entries and derives display names from either separator", () => {
    const list = removeRecentWorkspace(addRecentWorkspace([], "/w/a", 1), "/w/a");
    expect(list).toEqual([]);
    expect(workspaceName("/mnt/d/workspace/waf/")).toBe("waf");
    expect(workspaceName("D:\\workspace\\waf")).toBe("waf");
    expect(workspaceName("/")).toBe("/");
  });
});

describe("composer tool selection", () => {
  const baseSession = {
    mode: null,
    toolSurface: null,
    modelId: null,
    parentRunId: null,
    selectedSessionRootRunId: null,
    defaultSkills: ["a"],
    defaultConnectors: ["mcp-a"],
  } as const;

  it("falls back to workspace defaults when the task has no saved pick", () => {
    expect(composerToolSelection(baseSession, "run-1", workspaceToolDefaults(baseSession))).toEqual({
      skills: ["a"],
      connectors: ["mcp-a"],
      experts: [],
    });
  });

  it("uses per-task overrides without touching workspace defaults", () => {
    const session = {
      ...baseSession,
      taskToolDefaults: { "run-1": { skills: ["b"], connectors: [], experts: ["coach"] } },
    };
    expect(composerToolSelection(session, "run-1", workspaceToolDefaults(session))).toEqual({
      skills: ["b"],
      connectors: [],
      experts: ["coach"],
    });
    expect(composerToolSelection(session, "run-2", workspaceToolDefaults(session))).toEqual({
      skills: ["a"],
      connectors: ["mcp-a"],
      experts: [],
    });
  });

  it("patchTaskToolSelection merges partial updates for one task", () => {
    const session = patchTaskToolSelection(baseSession, "run-1", { skills: ["x"] }, workspaceToolDefaults(baseSession));
    expect(session.taskToolDefaults?.["run-1"]).toEqual({ skills: ["x"], connectors: ["mcp-a"], experts: [] });
  });

  it("migrateTaskToolSelection moves draft picks to the new session root", () => {
    const withDraft = patchTaskToolSelection(baseSession, "draft-1", { skills: ["z"] }, workspaceToolDefaults(baseSession));
    const migrated = migrateTaskToolSelection(withDraft, "draft-1", "run-new");
    expect(migrated.taskToolDefaults?.["run-new"]).toEqual({ skills: ["z"], connectors: ["mcp-a"], experts: [] });
    expect(migrated.taskToolDefaults?.["draft-1"]).toBeUndefined();
  });
});

describe("pinned sidebar tasks", () => {
  const base = {
    mode: null,
    toolSurface: null,
    modelId: null,
    parentRunId: null,
    selectedSessionRootRunId: null,
  } as const;

  it("setTaskPinned adds and removes one session root id", () => {
    const pinned = setTaskPinned(base, "run-1", true);
    expect(pinned.pinnedTaskIds).toEqual(["run-1"]);
    expect(setTaskPinned(pinned, "run-1", true)).toBe(pinned);
    expect(setTaskPinned(pinned, "run-1", false).pinnedTaskIds).toBeUndefined();
  });

  it("removeTaskPinned drops one entry and keeps the rest", () => {
    const session = { ...base, pinnedTaskIds: ["a", "b"] };
    expect(removeTaskPinned(session, "a").pinnedTaskIds).toEqual(["b"]);
    expect(removeTaskPinned(session, "z")).toBe(session);
  });

  it("parseAppPersistedState normalises pinnedTaskIds", () => {
    const parsed = parseAppPersistedState(
      JSON.stringify({ sessions: { "/w/a": { pinnedTaskIds: ["r1", "", "r1", 7, "r2"] } } }),
    );
    expect(parsed.sessions["/w/a"]?.pinnedTaskIds).toEqual(["r1", "r2"]);
  });
});

describe("archived sidebar tasks", () => {
  const base = {
    mode: null,
    toolSurface: null,
    modelId: null,
    parentRunId: null,
    selectedSessionRootRunId: null,
  } as const;

  it("setTaskArchived adds and removes one session root id", () => {
    const archived = setTaskArchived(base, "run-1", true);
    expect(archived.archivedTaskIds).toEqual(["run-1"]);
    expect(setTaskArchived(archived, "run-1", true)).toBe(archived);
    expect(setTaskArchived(archived, "run-1", false).archivedTaskIds).toBeUndefined();
  });

  it("archiving drops the pin so the two lists stay disjoint", () => {
    const pinned = { ...base, pinnedTaskIds: ["run-1", "run-2"] };
    const archived = setTaskArchived(pinned, "run-1", true);
    expect(archived.archivedTaskIds).toEqual(["run-1"]);
    expect(archived.pinnedTaskIds).toEqual(["run-2"]);
    expect(setTaskArchived(archived, "run-1", false).pinnedTaskIds).toEqual(["run-2"]);
  });

  it("removeTaskArchived drops one entry and keeps the rest", () => {
    const session = { ...base, archivedTaskIds: ["a", "b"] };
    expect(removeTaskArchived(session, "a").archivedTaskIds).toEqual(["b"]);
    expect(removeTaskArchived(session, "z")).toBe(session);
  });

  it("parseAppPersistedState normalises archivedTaskIds", () => {
    const parsed = parseAppPersistedState(
      JSON.stringify({ sessions: { "/w/a": { archivedTaskIds: ["r1", "", "r1", 7] } } }),
    );
    expect(parsed.sessions["/w/a"]?.archivedTaskIds).toEqual(["r1"]);
  });
});
