/** 可翻译的 reason code 对应的文案键；其余 code 是内部审计值，不进界面正文。 */
export type HarnessApprovalBlurbKey =
  | "stream.harnessApprovalNetwork"
  | "stream.harnessApprovalNotInAllowList"
  | "stream.harnessApprovalMcpGrant";

/** 默认不展示 policy 生成的英文 reason（execute tool … requires approval）。 */
export function harnessApprovalBlurb(
  reason: string | undefined,
  t?: (key: HarnessApprovalBlurbKey) => string,
): string | undefined {
  const r = reason?.trim();
  if (!r) return undefined;
  if (/requires approval/i.test(r) && /^(execute tool|write tool|read tool|shell tool)/i.test(r)) {
    return undefined;
  }
  // reason code 是内部审计值，不进界面正文：翻译成人类可读文案。
  if (/^sandbox:network$/i.test(r)) return t?.("stream.harnessApprovalNetwork");
  // `shell command not in allow list: <cmd>`——命令本体已由 `$ command` 行给出，正文只留结论。
  if (/^shell command not in allow list/i.test(r)) {
    return t?.("stream.harnessApprovalNotInAllowList");
  }
  // `<mcp:server:tool> 是外部工具，按设置需要逐次授权`：工具名已在摘要行 / 卡片头部，
  // 正文里不再重复线名，只留结论。
  if (/^(?:mcp|builtin):\S+\s+是外部工具/.test(r)) return t?.("stream.harnessApprovalMcpGrant");
  if (/^sandbox:|^policy:/.test(r)) return undefined;
  return r;
}
