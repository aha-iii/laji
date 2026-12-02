import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { lajiRoot } from "../src/main/laji-paths";

describe("lajiRoot", () => {
  it("uses LOCALAPPDATA on Windows", () => {
    expect(
      lajiRoot({ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, "win32", "C:\\Users\\me"),
    ).toBe("C:\\Users\\me\\AppData\\Local\\laji");
  });

  it("uses XDG data dir on Unix", () => {
    expect(lajiRoot({}, "linux", "/home/me")).toBe(path.join("/home/me", ".local", "share", "laji"));
  });

  it("honors LAJI_CONFIG_DIR override", () => {
    expect(lajiRoot({ LAJI_CONFIG_DIR: "/tmp/nerve" }, "linux", "/home/me")).toBe("/tmp/nerve");
  });
});
