import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { migrateDaemonConfig } from "../src/daemon/config-migrate";

describe("config migration", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-config-"));
  const configPath = path.join(dir, "config.toml");
  const log = { info: () => {}, warn: () => {}, error: () => {} };

  afterEach(() => {
    try {
      fs.unlinkSync(configPath);
    } catch {
      /* empty */
    }
  });

  it("adds permissions section without overwriting existing keys", () => {
    fs.writeFileSync(configPath, "[model]\nprovider = \"openai_compatible\"\n", "utf8");
    expect(migrateDaemonConfig(configPath, log)).toBe(true);
    const text = fs.readFileSync(configPath, "utf8");
    expect(text).toContain("[permissions]");
    expect(text).toContain('mode = "auto"');
    expect(text).toContain("[model]");
  });
});
