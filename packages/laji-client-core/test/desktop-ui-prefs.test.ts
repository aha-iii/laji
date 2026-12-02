import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  desktopUiPrefsKey,
  parseDesktopUiPrefs,
  readDesktopUiPrefs,
  writeDesktopUiPrefs,
} from "../src/shared/desktop-ui-prefs";

describe("desktop-ui-prefs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-ui-prefs-"));
  const env = { LAJI_DATA_DIR: dir };

  afterEach(() => {
    for (const name of fs.readdirSync(dir)) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  });

  it("round-trips the switches the chat UI reads", () => {
    const written = writeDesktopUiPrefs(
      {
        showMemoryRows: true,
        showCompactRows: false,
        conversationUsageSummary: "always",
        conversationRenderMode: "fold",
        conversationLazyHistory: true,
        showTurnNav: false,
        composerEnterWithCtrl: true,
        composerBusyPolicy: "parallel",
        composerQueuedSendPolicy: "interrupt",
        planApproveAutoExecute: true,
      },
      env,
    );
    expect(readDesktopUiPrefs(env)).toEqual(written);
  });

  it("keeps omitted keys absent so the component default still applies", () => {
    const written = writeDesktopUiPrefs({ showCompactRows: false }, env);
    expect(written).toEqual({ showCompactRows: false });
    expect(readDesktopUiPrefs(env)).toEqual({ showCompactRows: false });
  });

  it("drops mistyped values instead of defaulting them", () => {
    const parsed = parseDesktopUiPrefs(
      '{"showMemoryRows":"yes","conversationUsageSummary":"neon","conversationRenderMode":"zoom","composerBusyPolicy":"queue","planApproveAutoExecute":1}',
    );
    expect(parsed).toEqual({ composerBusyPolicy: "queue" });
  });

  it("treats unreadable or malformed files as no preferences", () => {
    expect(parseDesktopUiPrefs("not json")).toEqual({});
    expect(readDesktopUiPrefs(env)).toEqual({});
  });

  it("changes the key only when a value changes", () => {
    const a = desktopUiPrefsKey({ showMemoryRows: true });
    expect(desktopUiPrefsKey({ showMemoryRows: true })).toBe(a);
    expect(desktopUiPrefsKey({ showMemoryRows: false })).not.toBe(a);
  });
});
