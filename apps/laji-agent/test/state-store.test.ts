import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { StateStore } from "../src/main/state-store";
import { normalizeSettings } from "../src/shared/settings";
import { parseUserSettingsDocument } from "../src/shared/settings-file";

let tmp: string;
let settingsFile: string;
let legacyStateFile: string;
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-state-"));
  settingsFile = path.join(tmp, "User", "settings.json");
  legacyStateFile = path.join(tmp, "state.json");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("StateStore", () => {
  it("starts from defaults when the file does not exist", () => {
    const store = new StateStore(settingsFile, quiet);
    expect(store.hadPersistedSettings).toBe(false);
    expect(store.currentWorkspace).toBeNull();
    expect(store.recentWorkspaces).toEqual([]);
    expect(store.settings.defaultMode).toBe("auto");
  });

  it("persists workspace, session and settings in User/settings.json on flush", () => {
    const store = new StateStore(settingsFile, quiet);
    store.openWorkspace("/w/one", 1_000);
    store.setSession("/w/one", { mode: "auto", parentRunId: "r1" });
    store.setSettings(normalizeSettings({ uiFontSize: "15" }));
    store.flush();

    const onDisk = parseUserSettingsDocument(fs.readFileSync(settingsFile, "utf8"));
    expect(onDisk.session.currentWorkspace).toBe("/w/one");
    expect(onDisk.session.sessions["/w/one"]).toEqual({
      mode: "auto",
      toolSurface: null,
      modelId: null,
      parentRunId: "r1",
      selectedSessionRootRunId: null,
    });
    expect(onDisk.settings.uiFontSize).toBe("15");
    expect(fs.existsSync(legacyStateFile)).toBe(false);
    expect(fs.readdirSync(tmp).filter((f) => f.includes(".tmp"))).toEqual([]);
  });

  it("reloads the persisted state in a new instance", () => {
    const first = new StateStore(settingsFile, quiet);
    first.openWorkspace("/w/one", 1);
    first.openWorkspace("/w/two", 2);
    first.setSession("/w/two", { modelId: "anthropic/claude" });
    first.flush();

    const second = new StateStore(settingsFile, quiet);
    expect(second.currentWorkspace?.path).toBe("/w/two");
    expect(second.recentWorkspaces.map((r) => r.path)).toEqual(["/w/two", "/w/one"]);
    expect(second.session("/w/two")).toEqual({
      mode: null,
      toolSurface: null,
      modelId: "anthropic/claude",
      parentRunId: null,
      selectedSessionRootRunId: null,
    });
  });

  it("ensureDefaultWorkbench selects workbench on first install", () => {
    const store = new StateStore(settingsFile, quiet);
    const wb = path.join(tmp, "workbench");
    fs.mkdirSync(wb, { recursive: true });
    const entry = store.ensureDefaultWorkbench(wb, 1);
    expect(entry.kind).toBe("workbench");
    expect(store.currentWorkspace?.path).toBe(wb);
    expect(store.recentWorkspaces[0]?.path).toBe(wb);
    expect(store.session(wb)).toEqual({
      mode: "auto",
      toolSurface: "chat",
      modelId: null,
      parentRunId: null,
      selectedSessionRootRunId: null,
    });
  });

  it("migrates legacy state.json into User/settings.json and removes state.json", () => {
    fs.writeFileSync(
      legacyStateFile,
      JSON.stringify(
        {
          version: 1,
          settings: {
            uiFontSize: "18",
            harnessFontSize: "15",
            provider: "openai_compatible",
            modelId: "legacy-model",
            baseUrl: "https://models.example.test/v1",
            presets: ["openai_compatible/legacy-preset"],
            disabledDaemonProfiles: ["hidden-model"],
          },
          recentWorkspaces: [{ path: "/w/one", name: "one", lastOpenedMs: 1, kind: "folder" }],
          currentWorkspace: "/w/one",
          sessions: {},
          dismissedTaskKeys: [],
          panelWidth: null,
          windowBounds: null,
        },
        null,
        2,
      ),
    );
    const store = new StateStore(settingsFile, quiet);
    expect(store.hadPersistedSettings).toBe(true);
    expect(store.settings.uiFontSize).toBe("18");
    expect(store.currentWorkspace?.path).toBe("/w/one");
    store.flush();
    expect(fs.existsSync(legacyStateFile)).toBe(false);
    const onDisk = parseUserSettingsDocument(fs.readFileSync(settingsFile, "utf8"));
    expect(onDisk.settings.uiFontSize).toBe("18");
    expect(onDisk.settings.models.map((model) => model.modelId)).toEqual(["legacy-model", "legacy-preset"]);
    expect(onDisk.settings.models[0]?.baseUrl).toBe("https://models.example.test/v1");
    expect(onDisk.settings.disabledDaemonProfiles).toEqual(["hidden-model"]);
    expect(onDisk.session.currentWorkspace).toBe("/w/one");
  });

  it("keeps a valid state when the existing legacy file is corrupt", () => {
    fs.writeFileSync(legacyStateFile, "}{ not json");
    const store = new StateStore(settingsFile, quiet);
    expect(store.recentWorkspaces).toEqual([]);
    store.openWorkspace("/w/one", 1);
    store.flush();
    expect(parseUserSettingsDocument(fs.readFileSync(settingsFile, "utf8")).session.currentWorkspace).toBe("/w/one");
  });
});
