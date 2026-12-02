import { describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS, HISTORY_LIMIT_MAX, normalizeSettings, resolveTheme, toModelSettings } from "../src/shared/settings";
import {
  MAX_RECENT_WORKSPACES,
  addRecentWorkspace,
  dismissTaskKey,
  ensureWorkbenchInRecents,
  normalizePersistedState,
  parsePersistedState,
  removeRecentWorkspace,
  reorderRecentWorkspaces,
  serializeState,
  workspaceName,
} from "../src/shared/state";

describe("settings normalisation", () => {
  it("falls back to defaults for missing and malformed fields", () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings("nope")).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ defaultMode: "yolo", theme: "neon", locale: "de", historyLimit: "many" })).toEqual(DEFAULT_SETTINGS);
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
      historyLimit: 12,
    });
    expect(s.models).toEqual([]);
    expect(s.provider).toBe("");
    expect(s.defaultMode).toBe("plan");
    expect(s.daemonPath).toBe("/usr/local/bin/laji");
    expect(s.autoStartDaemon).toBe(false);
    expect(s.theme).toBe("light");
    expect(s.locale).toBe("en");
    expect(s.historyLimit).toBe(12);
  });

  it("clamps the history limit to the daemon's accepted range", () => {
    expect(normalizeSettings({ historyLimit: 0 }).historyLimit).toBe(1);
    expect(normalizeSettings({ historyLimit: 5_000 }).historyLimit).toBe(HISTORY_LIMIT_MAX);
    expect(normalizeSettings({ historyLimit: 20.6 }).historyLimit).toBe(21);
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

  it("always uses cortex uiStyle on desktop", () => {
    expect(normalizeSettings({ uiStyle: "cursor" }).uiStyle).toBe("cortex");
    expect(normalizeSettings({ uiStyle: "bogus" }).uiStyle).toBe("cortex");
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
      modelId: "x/y",
      parentRunId: "r1",
      selectedSessionRootRunId: null,
    });
    expect(state.sessions["/b"]).toEqual({
      mode: null,
      modelId: null,
      parentRunId: null,
      selectedSessionRootRunId: null,
    });
    expect(state.sessions["/c"]).toBeUndefined();
  });

  it("survives a serialize / parse round trip", () => {
    const original = normalizePersistedState({
      settings: { provider: "anthropic", historyLimit: 7 },
      recentWorkspaces: [{ path: "/w/one", name: "one", lastOpenedMs: 5 }],
      currentWorkspace: "/w/one",
      sessions: { "/w/one": { mode: "plan", modelId: null, parentRunId: "r9" } },
      dismissedTaskKeys: ["/w/one\0r9"],
      panelWidth: 520,
    });
    expect(parsePersistedState(serializeState(original))).toEqual(original);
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
  it("refreshes timestamp in place without reordering", () => {
    let list = addRecentWorkspace([], "/w/a", 1);
    list = addRecentWorkspace(list, "/w/b", 2);
    list = addRecentWorkspace(list, "/w/a", 3);
    expect(list.map((r) => r.path)).toEqual(["/w/a", "/w/b"]);
    expect(list[0]?.lastOpenedMs).toBe(3);
  });

  it("appends new entries at the end", () => {
    let list = addRecentWorkspace([], "/w/a", 1);
    list = addRecentWorkspace(list, "/w/b", 2);
    expect(list.map((r) => r.path)).toEqual(["/w/a", "/w/b"]);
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
  });

  it("removes entries and derives display names from either separator", () => {
    const list = removeRecentWorkspace(addRecentWorkspace([], "/w/a", 1), "/w/a");
    expect(list).toEqual([]);
    expect(workspaceName("/mnt/d/workspace/waf/")).toBe("waf");
    expect(workspaceName("D:\\workspace\\waf")).toBe("waf");
    expect(workspaceName("/")).toBe("/");
  });
});
