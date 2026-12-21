import { expect, it } from "vitest";
import { makeWebviewI18n } from "../src/i18n";
import type { ToolItem } from "@laji/client-core/shared/model";
import { desktopOutcomeLabel, desktopSummary } from "../src/desktop-summary";

it("shows desktop plans without echoing typed text or raw arguments", () => {
  const { t } = makeWebviewI18n("zh-CN");
  const steps = [{ action: "type", text: "sample" }, { action: "key", key: "tab" }];
  expect(desktopSummary("builtin__computer_use", JSON.stringify({ app: "Chrome", op: "sequence", steps }), t))
    .toEqual({ label: "Chrome", detail: "连续操作 · 2 步" });
  expect(desktopSummary("mcp:pet-hands:run_steps", JSON.stringify({ steps }), t)?.detail).toBe("连续操作 · 2 步");
  expect(desktopSummary("builtin:computer_use", '{"text":"private', t)?.detail).toBe("");
  expect(desktopSummary("builtin:read_file", "{}", t)).toBeUndefined();
});

it("separates the last desktop outcome from run completion and unrelated JSON", () => {
  const { t } = makeWebviewI18n("zh-CN");
  const item = (state: string) => ({
    kind: "tool", toolName: "builtin__computer_use", argumentsJson: '{"goal":"inspect"}',
    output: JSON.stringify({ desktop_status: state, summary: "arbitrary text" }),
  } as ToolItem);
  expect(desktopOutcomeLabel([item("blocked")], t)).toBe("桌面操作受阻");
  expect(desktopOutcomeLabel([item("needs_input")], t)).toBe("等待你确认");
  expect(desktopOutcomeLabel([item("budget_exhausted")], t)).toBe("已达执行上限");
  expect(desktopOutcomeLabel([item("blocked"), item("completed")], t)).toBeUndefined();
  expect(desktopOutcomeLabel([{ ...item("paused"), argumentsJson: '{"op":"read"}' }], t)).toBeUndefined();
  expect(desktopOutcomeLabel([item("blocked"), { ...item("paused"), toolName:"builtin:read_file" }], t)).toBeUndefined();
});
