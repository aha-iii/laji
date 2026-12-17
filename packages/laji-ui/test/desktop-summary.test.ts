import { expect, it } from "vitest";
import { makeWebviewI18n } from "../src/i18n";
import { desktopSummary } from "../src/desktop-summary";

it("shows desktop plans without echoing typed text or raw arguments", () => {
  const { t } = makeWebviewI18n("zh-CN");
  const steps = [{ action: "type", text: "sample" }, { action: "key", key: "tab" }];
  expect(desktopSummary("builtin__computer_use", JSON.stringify({ app: "Chrome", op: "sequence", steps }), t))
    .toEqual({ label: "Chrome", detail: "连续操作 · 2 步" });
  expect(desktopSummary("mcp:pet-hands:run_steps", JSON.stringify({ steps }), t)?.detail).toBe("连续操作 · 2 步");
  expect(desktopSummary("builtin:computer_use", '{"text":"private', t)?.detail).toBe("");
  expect(desktopSummary("builtin:read_file", "{}", t)).toBeUndefined();
});
