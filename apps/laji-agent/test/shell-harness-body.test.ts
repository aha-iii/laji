// Guard: shell 行的两处文本必须各司其职——折叠行给人话描述，展开区给完整命令。
//
// 症状：描述被抬到行文本后（a）展开区又渲染一遍，同一句话出现两次；（b）命令整段从 UI 消失，
// 或者被 `inlineShellCommand` 截成「首行 + 还有 n 行」而不是完整脚本。
// 这些是 source-level 断言：renderer 没有组件级测试环境（vitest 只跑 node，未安装 jsdom /
// testing-library），约定同 test/workspace-add-popover-parity.test.ts。

import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const read = (rel: string) => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const compact = (s: string) => s.replace(/\s+/g, " ");

const BLOCK = read("../../../packages/laji-ui/src/components/ShellHarnessBlock.tsx");
const CARD = read("../../../packages/laji-ui/src/components/ShellRunCard.tsx");
const BODY = CARD.slice(CARD.indexOf("export function ShellRunHarnessBody"));

describe("shell harness body renders the command, not the description", () => {
  it("keeps `description` out of the body props", () => {
    expect(compact(CARD)).toContain(
      'export type ShellRunHarnessBodyProps = Omit< Props, "defaultExpanded" | "timeoutMs" | "approvalReason" | "description" >;',
    );
  });

  it("shows the `$ command` block above the output pane", () => {
    expect(BODY.length, "ShellRunHarnessBody is missing").toBeGreaterThan(0);
    const commandBlock = BODY.indexOf('className="shell-run-command-block"');
    const outputPane = BODY.indexOf("shell-terminal");
    expect(commandBlock, "the `$ command` block is missing from the body").toBeGreaterThan(-1);
    expect(outputPane, "the terminal output pane is missing from the body").toBeGreaterThan(-1);
    expect(commandBlock, "the command must sit above the output pane").toBeLessThan(outputPane);
    expect(BODY).toContain("<ShellCommandHighlight command={command} />");
  });

  it("states why a pending approval waits, above the `$ command` block", () => {
    // 原型顺序：摘要行 → 告警卡 → `$ command`。卡由 block 层渲染，所以决策态也能带结果徽标；
    // 放在 body 里会两件坏事：待审批时在命令下方、而批准后卡会消失。
    expect(BLOCK).toContain("harnessApprovalBlurb(approvalReason, t)");
    expect(compact(BLOCK)).toContain("<ApprovalReasonNotice");
    expect(compact(BLOCK)).toContain('decision={approval?.decision ?? "pending"}');
    expect(BODY).not.toContain("<ApprovalReasonNotice");
    expect(BODY).not.toContain("plan.status.awaitingConfirm");
  });

  it("hands the body the raw command (multi-line scripts stay complete)", () => {
    expect(BLOCK).toContain("command={command}");
    expect(BLOCK).not.toContain("inlineShellCommand");
  });
});
