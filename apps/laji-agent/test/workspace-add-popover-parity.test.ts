// Guard: 侧栏 space 行「+」的弹窗必须与聊天框「+」（ComposerAddMenu）共用同一套外壳。
//
// 症状：侧栏「+」点 Skills / MCPs / Experts 出来的面板与聊天框「+」的对应面板完全不同
// ——一级菜单被卸载、宽度随内容飘、窄视口不堆叠、二级面板高度不受视口约束。
//
// 这些是 source-level 断言：renderer 没有组件级测试环境（vitest 只跑 node，未安装 jsdom /
// testing-library），而回归恰好是「用一个条件把一级菜单包起来」「把 600/320 换成别的数字」
// 这类能躲过类型检查的编辑。约定同 test/memory-scope.test.ts。

import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const read = (rel: string) => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const compact = (s: string) => s.replace(/\s+/g, " ");

const SIDEBAR = compact(read("../src/renderer/components/WorkspaceAddPopover.tsx"));
const CHAT = compact(read("../../../packages/laji-ui/src/components/ComposerAddMenu.tsx"));
const LAYOUT = compact(read("../../../packages/laji-ui/src/composer-add-popover-layout.ts"));
const STYLES = read("../../../packages/laji-ui/src/styles.css");

const ENTRIES: Array<[string, string]> = [
  ["WorkspaceAddPopover", SIDEBAR],
  ["ComposerAddMenu", CHAT],
];

function cssBlock(selector: string): string {
  const start = STYLES.indexOf(`${selector} {`);
  expect(start, `missing CSS rule: ${selector}`).toBeGreaterThan(-1);
  const end = STYLES.indexOf("}", start);
  return STYLES.slice(start, end);
}

describe("sidebar + popover shell parity with the chat composer", () => {
  it("renders the first-level menu unconditionally in both entry points", () => {
    for (const [name, src] of ENTRIES) {
      const menu = src.indexOf('<div className="composer-add-menu"');
      expect(menu, `${name}: .composer-add-menu is missing`).toBeGreaterThan(-1);
      // A `panel === "root" ? (<div className="composer-add-menu"` gate is the regression.
      expect(src, `${name}: the first-level menu is gated behind a panel condition`).not.toMatch(
        /(?:=== "root"|!== "root") \? \(<div className="composer-add-menu"/,
      );
      expect(src, `${name}: the menu must not be rendered by a panel === "root" branch`).not.toContain(
        'panel === "root"',
      );
    }
  });

  it("marks duo mode on the root element only while a sub-panel is open", () => {
    const expected = 'className={`composer-add-root composer-add-root-fixed${panel !== "root" ? " duo" : ""}`}';
    for (const [name, src] of ENTRIES) {
      expect(src, `${name}: root className diverged from the shared shell`).toContain(
        src === SIDEBAR ? expected.replace("composer-add-root-fixed", "composer-add-root-fixed composer-add-anchor-below") : expected,
      );
    }
  });

  it("wraps each sub-panel in .composer-add-flyout-wrap (right-hand radius is CSS-side)", () => {
    // Chat has one extra panel: the approval-mode list.
    const expected: Array<[string, number]> = [
      [SIDEBAR, 3],
      [CHAT, 4],
    ];
    for (const [src, count] of expected) {
      const wraps = src.match(/className="composer-add-flyout-wrap"/g) ?? [];
      expect(wraps.length).toBe(count);
    }
  });

  it("uses the same flyout components on both sides", () => {
    for (const flyout of ["ComposerSkillsFlyout", "ComposerConnectorsFlyout", "ComposerExpertsFlyout"]) {
      for (const [name, src] of ENTRIES) {
        expect(src, `${name}: ${flyout} is not rendered`).toContain(`<${flyout}`);
      }
    }
  });

  it("sizes the root 600px in duo / 320px solo on both sides", () => {
    expect(SIDEBAR).toContain("const rootWidth = Math.min(duo ? 600 : 320, maxWidth);");
    expect(LAYOUT).toContain("const desired = duo ? 600 : 320;");
    expect(LAYOUT).toContain("const menuWidth = Math.min(desired, maxWidth);");
    expect(CHAT).toContain("layoutComposerAddPopoverRoot");
  });

  it("stacks the duo layout on narrow boundaries with the same threshold", () => {
    expect(SIDEBAR).toContain("const narrow = duo && maxWidth < 560;");
    expect(SIDEBAR).toContain('el.classList.toggle("narrow", narrow)');
    expect(LAYOUT).toContain("const narrow = duo && maxWidth < 560;");
    expect(LAYOUT).toContain('root.classList.toggle("narrow", narrow)');
  });

  it("caps the flyout height from the viewport on both sides", () => {
    expect(SIDEBAR).toContain('el.querySelector<HTMLElement>(".composer-add-flyout")');
    expect(SIDEBAR).toContain("flyout.style.maxHeight");
    expect(LAYOUT).toContain('root.querySelector<HTMLElement>(".composer-add-flyout")');
    expect(LAYOUT).toContain("flyout.style.maxHeight");
  });

  it("keeps the duo menu at 302px with the joined inner radius", () => {
    const duoMenu = cssBlock(".composer-add-root.duo .composer-add-menu");
    expect(duoMenu).toContain("width: 302px");
    expect(duoMenu).toContain("border-radius: 12px 0 0 12px");
    expect(duoMenu).toContain("border-right: none");
  });

  it("keeps bottom-aligned duo and the narrow stacking rules in CSS", () => {
    expect(cssBlock(".composer-add-root.duo")).toContain("align-items: flex-end");
    const narrow = cssBlock(".composer-add-root.duo.narrow");
    expect(narrow).toContain("flex-direction: column");
    expect(narrow).toContain("align-items: stretch");
  });

  it("offers exactly four first-level buttons in the sidebar (chat keeps five)", () => {
    const countItems = (src: string) => (src.match(/className="composer-add-item(?: has-sub)?"/g) ?? []).length;
    expect(countItems(SIDEBAR), "sidebar first level must stay at New task / Skills / MCPs / Experts").toBe(4);
    expect(countItems(CHAT)).toBe(5);
    for (const key of ["workspace.add.newTask", "workspace.add.skills", "workspace.add.connectors", "workspace.add.experts"]) {
      expect(SIDEBAR, `sidebar button label key missing: ${key}`).toContain(`t("${key}")`);
    }
    expect(SIDEBAR).not.toContain("composer.add.image");
    expect(SIDEBAR).not.toContain("composer.add.approvalModes");
  });

  it("resolves every workspace.add.* label in both locales", () => {
    const en = compact(read("../src/renderer/i18n/en.ts"));
    const zh = compact(read("../src/renderer/i18n/zh-CN.ts"));
    for (const key of [
      "workspace.add.title",
      "workspace.add.newTask",
      "workspace.add.skills",
      "workspace.add.connectors",
      "workspace.add.experts",
    ]) {
      expect(en, `en.ts missing ${key}`).toContain(`"${key}":`);
      expect(zh, `zh-CN.ts missing ${key}`).toContain(`"${key}":`);
    }
  });
});
