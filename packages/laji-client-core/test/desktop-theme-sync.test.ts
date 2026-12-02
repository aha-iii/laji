import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  desktopThemeSyncEnvVars,
  parseDesktopThemeSync,
  readDesktopThemeSync,
  writeDesktopThemeSync,
} from "../src/shared/desktop-theme-sync";

describe("desktop-theme-sync", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-theme-sync-"));
  const env = { LAJI_DATA_DIR: dir };

  afterEach(() => {
    for (const name of fs.readdirSync(dir)) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  });

  it("round-trips theme preference and effective mode", () => {
    const written = writeDesktopThemeSync({ preference: "dark", effective: "dark" }, env);
    const read = readDesktopThemeSync(env);
    expect(read).toEqual(written);
    expect(desktopThemeSyncEnvVars(written)).toEqual({
      NERVE_DESKTOP_THEME: "dark",
      NERVE_DESKTOP_THEME_PREF: "dark",
    });
  });

  it("rejects malformed payloads", () => {
    expect(parseDesktopThemeSync('{"preference":"neon"}')).toBeNull();
  });
});
