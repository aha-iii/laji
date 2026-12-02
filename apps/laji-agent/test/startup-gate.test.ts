import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { shouldUseStartupGate } from "../src/main/startup-gate";

describe("shouldUseStartupGate", () => {
  const prevSkip = process.env.LAJI_SKIP_STARTUP_GATE;
  const prevForce = process.env.LAJI_STARTUP_GATE;

  afterEach(() => {
    if (prevSkip === undefined) delete process.env.LAJI_SKIP_STARTUP_GATE;
    else process.env.LAJI_SKIP_STARTUP_GATE = prevSkip;
    if (prevForce === undefined) delete process.env.LAJI_STARTUP_GATE;
    else process.env.LAJI_STARTUP_GATE = prevForce;
  });

  it("enables gate for packaged builds", () => {
    expect(shouldUseStartupGate("/any/path", true)).toBe(true);
  });

  it("enables gate for dev mirror layout", () => {
    const mirror = path.join(os.homedir(), "laji-dev", "apps", "laji-agent");
    expect(shouldUseStartupGate(mirror, false)).toBe(true);
  });

  it("skips gate for plain repo dev unless forced", () => {
    const repo = path.join("D:", "workspace", "waf", "Nerve-agent", "Laji", "apps", "laji-agent");
    expect(shouldUseStartupGate(repo, false)).toBe(false);
  });

  it("respects LAJI_SKIP_STARTUP_GATE", () => {
    process.env.LAJI_SKIP_STARTUP_GATE = "1";
    expect(shouldUseStartupGate("/any", true)).toBe(false);
  });
});
