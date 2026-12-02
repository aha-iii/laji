import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  allocatePrivateEngineRuntimeDir,
  usePrivateEngine,
} from "../src/main/daemon";

describe("private engine runtime", () => {
  it("defaults to private unless LAJI_SHARED_ENGINE", () => {
    expect(usePrivateEngine({})).toBe(true);
    expect(usePrivateEngine({ LAJI_SHARED_ENGINE: "1" })).toBe(false);
    expect(usePrivateEngine({ LAJI_SHARED_ENGINE: "true" })).toBe(false);
  });

  it("allocates laji/ under temp root", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "laji-priv-"));
    const root = allocatePrivateEngineRuntimeDir(4242, tmp);
    expect(root).toBe(path.join(tmp, "laji-engine-4242"));
    expect(fs.existsSync(path.join(root, "laji"))).toBe(true);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
