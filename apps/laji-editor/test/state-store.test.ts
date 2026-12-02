import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { StateStore } from "../src/main/state-store";
import { normalizeSettings } from "../src/shared/settings";
import { parsePersistedState } from "../src/shared/state";

let tmp: string;
let file: string;
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-state-"));
  file = path.join(tmp, "state.json");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("StateStore", () => {
  it("starts from defaults when the file does not exist", () => {
    const store = new StateStore(file, quiet);
    expect(store.currentWorkspace).toBeNull();
    expect(store.recentWorkspaces).toEqual([]);
    expect(store.settings.defaultMode).toBe("auto");
  });

  it("persists workspace, session and settings changes atomically on flush", () => {
    const store = new StateStore(file, quiet);
    store.openWorkspace("/w/one", 1_000);
    store.setSession("/w/one", { mode: "auto", parentRunId: "r1" });
    store.setSettings(normalizeSettings({ provider: "anthropic", historyLimit: 9 }));
    store.flush();

    const onDisk = parsePersistedState(fs.readFileSync(file, "utf8"));
    expect(onDisk.currentWorkspace).toBe("/w/one");
    expect(onDisk.sessions["/w/one"]).toEqual({
      mode: "auto",
      modelId: null,
      parentRunId: "r1",
      selectedSessionRootRunId: null,
    });
    expect(onDisk.settings.provider).toBe("anthropic");
    expect(onDisk.settings.historyLimit).toBe(9);
    // No temp file is left next to the target.
    expect(fs.readdirSync(tmp).filter((f) => f.includes(".tmp"))).toEqual([]);
  });

  it("reloads the persisted state in a new instance", () => {
    const first = new StateStore(file, quiet);
    first.openWorkspace("/w/one", 1);
    first.openWorkspace("/w/two", 2);
    first.setSession("/w/two", { modelId: "anthropic/claude" });
    first.flush();

    const second = new StateStore(file, quiet);
    expect(second.currentWorkspace?.path).toBe("/w/two");
    expect(second.recentWorkspaces.map((r) => r.path)).toEqual(["/w/one", "/w/two"]);
    expect(second.session("/w/two")).toEqual({
      mode: null,
      modelId: "anthropic/claude",
      parentRunId: null,
      selectedSessionRootRunId: null,
    });
  });

  it("removing a workspace drops its session and clears it as current", () => {
    const store = new StateStore(file, quiet);
    store.openWorkspace("/w/one", 1);
    store.setSession("/w/one", { parentRunId: "r1" });
    store.removeWorkspace("/w/one");
    expect(store.currentWorkspace).toBeNull();
    expect(store.recentWorkspaces).toEqual([]);
    expect(store.session("/w/one")).toBeNull();
  });

  it("keeps a valid state when the existing file is corrupt", () => {
    fs.writeFileSync(file, "}{ not json");
    const store = new StateStore(file, quiet);
    expect(store.recentWorkspaces).toEqual([]);
    store.openWorkspace("/w/one", 1);
    store.flush();
    expect(parsePersistedState(fs.readFileSync(file, "utf8")).currentWorkspace).toBe("/w/one");
  });
});
