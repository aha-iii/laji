/**
 * 上下文闸「取回」工具（`builtin:read_cleared_result`）的行展示模型。
 *
 * ## 为什么必须在渲染侧解析入参
 *
 * 清闸的语义是「丢内容、保调用记录」：历史 `tool_result` 的正文被移除，但那条
 * `tool_use` 调用记录还在，模型因此仍知道 `call_id`。这个工具就是拿 `call_id`
 * 把原文要回来 —— 行上能展示的东西（`call_id`、取回了多少字符）全部只在工具
 * 的入参与返回体里，通用兜底行拿不到。
 *
 * ## 行文字口径
 *
 * 行 = `[tag 分类] · [verb 动作] [name 名字] [meta]`：
 *
 * 1. **tag 位只放分类**，恒为 `Recall`（在 `GatePullHarnessRow` 写死，对齐
 *    `tagLabelFor()` 的英文术语惯例）—— 不随对象变、不查 i18n；
 * 2. **verb 位两态**：`正在取回 / 取回`；
 * 3. **name 位** = 截断的 `call_id` —— 「取回哪一次调用的输出」是这一行唯一有用的锚点，
 *    截 `NAME_MAX_CHARS` 字符（`title` 保全文）；
 * 4. **meta 位** = 取回字符数。
 *
 * 展开体给出取回的原文（纯文本、截断）。
 */

import { parseArgs, truncate } from "@laji/client-core/shared/args";
import type { ToolItem } from "@laji/client-core/shared/model";

import type { MessageKey, Params } from "./i18n";

type GateT = (key: MessageKey, params?: Params) => string;

/** 行上名字位的字符上限（`call_id` 一般短，截断只为兜底）。 */
export const NAME_MAX_CHARS = 18;

function strArg(argumentsJson: string, key: string): string | undefined {
  const v = parseArgs(argumentsJson)?.[key];
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** 展开体一条：纯文本值。 */
export interface GateBodyItem {
  value: string;
}

/** 展开体一组：分组小标题（灰） + 若干条。 */
export interface GateBodyGroup {
  title: string;
  items: GateBodyItem[];
}

/** 行首屏（不展开）要显示的字段。 */
export interface GatePullRowFields {
  verb: string;
  /** 空串 = 没有 `call_id`（理论上不会发生），由行渲染跳过。 */
  name: string;
  meta?: string;
}

export interface GatePullView extends GatePullRowFields {
  groups: GateBodyGroup[];
}

/** 取回行的首屏字段：名字 = `call_id`，meta = 取回字符数。 */
export function gatePullRowFields(tool: ToolItem, t: GateT): GatePullRowFields {
  const live = tool.state === "running" || tool.state === "awaiting";
  const callId = strArg(tool.argumentsJson, "call_id") ?? "";
  const chars = tool.output?.trim().length ?? 0;
  return {
    verb: live ? t("gate.verb.clearing") : t("gate.verb.clear"),
    name: callId ? truncate(callId, NAME_MAX_CHARS) : "",
    meta: chars > 0 ? t("gate.clearedChars", { n: chars }) : undefined,
  };
}

/**
 * 取回原文是 markdown，而展开体是纯文本 —— 不脱标记就会出现
 * `结论**：…没有创建 \`x.html\`**` 这种半截星号。
 */
function plainText(value: string): string {
  return value
    .replace(/`+/g, "")
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 展开体：取回的原文（截断）。 */
export function gatePullBodyGroups(tool: ToolItem, t: GateT): GateBodyGroup[] {
  const text = tool.output?.trim();
  if (!text) return [];
  return [
    {
      title: t("gate.group.cleared"),
      items: [{ value: truncate(plainText(text), 600) }],
    },
  ];
}

export function buildGatePullView(tool: ToolItem, t: GateT): GatePullView {
  return { ...gatePullRowFields(tool, t), groups: gatePullBodyGroups(tool, t) };
}
