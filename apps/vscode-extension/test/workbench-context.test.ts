import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { WORKBENCH_DIR_NAME, lajiDataRoot, workbenchRootPath } from "../src/panel/laji-data-root";

describe("workbench context", () => {
  it("resolves laji data root on Windows", () => {
    const root = lajiDataRoot(
      { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" },
      "win32",
      "C:\\Users\\me",
    );
    expect(root).toBe(path.join("C:\\Users\\me\\AppData\\Local", "laji"));
  });

  it("honours LAJI_DATA_DIR override", () => {
    expect(lajiDataRoot({ LAJI_DATA_DIR: "/tmp/laji-dev" }, "linux", "/home/me")).toBe("/tmp/laji-dev");
  });

  it("workbench lives under data root", () => {
    expect(workbenchRootPath({ LAJI_DATA_DIR: "/data/laji" }, "linux", "/home/me")).toBe(
      path.join("/data/laji", WORKBENCH_DIR_NAME),
    );
  });
});
