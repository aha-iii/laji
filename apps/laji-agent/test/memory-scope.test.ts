// Guard: Settings → 记忆 must READ and WRITE the same workspace scope.
//
// The page shows its scope in a dedicated row ("作用域 + 工作区下拉"). Mutations that silently fall
// back to "whatever workspace happens to be open" break that promise: after switching the dropdown,
// `memory:add` wrote to workspace A while the list re-read workspace B — the toast said "added" and
// the entry never showed up, not even after a reload.
//
// These are source-level assertions on purpose. The renderer has no component-level test harness,
// and the regression is a one-token edit (`wsPath` → `""`) that neither typecheck nor the IPC
// contract can catch (the contract legitimately types `workspace` as a string). Guarding the call
// site is the cheapest way to keep it from coming back.

import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SRC = fs.readFileSync(
  fileURLToPath(new URL("../src/renderer/components/MemorySettings.tsx", import.meta.url)),
  "utf8",
);
const COMPACT = SRC.replace(/\s+/g, " ");

const MUTATIONS = ["memory:add", "memory:replace", "memory:remove", "memory:resolveDefer"] as const;

/** Reads must use the same scope as the list they accompany (the page shows it in its own row). */
const SCOPED_READS = ["memory:entries", "memory:defers"] as const;

describe("MemorySettings scope consistency", () => {
  for (const method of SCOPED_READS) {
    it(`${method} reads for the scope row (never an implicit workspace)`, () => {
      expect(COMPACT).toContain(`invoke("${method}", { workspace: ws })`);
    });
  }

  for (const method of MUTATIONS) {
    it(`${method} writes to the displayed scope, not currentWorkspace`, () => {
      const call = COMPACT.match(new RegExp(`invoke\\("${method}", \\{[^}]*\\}\\)`))?.[0] ?? "";
      expect(call, `${method} call missing from MemorySettings.tsx`).not.toBe("");
      expect(call).toContain("workspace: wsPath");
      expect(call).not.toContain('workspace: ""');
    });
  }

  it("keeps the scope row visible (removing it re-hides which project you are editing)", () => {
    expect(COMPACT).toContain("nd-memory-scope-select");
    expect(COMPACT).toContain("settings.memory.scope");
  });
});
