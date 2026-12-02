/** Strip the long tool catalog from runtime `unknown tool` errors. */
export function stripToolFailureNoise(output: string): string {
  return output.trim().replace(/\.\s*Available:.*$/s, "").trim();
}

/** Wire/internal name from `unknown tool: …` output, if present. */
export function parseUnknownToolFromFailure(output: string): string | null {
  const m = stripToolFailureNoise(output).match(/^unknown tool:\s*(\S+)/i);
  return m?.[1] ?? null;
}

/** User rejected an approval card; runtime returns English instructions for the model only. */
export function parseUserDeclinedApprovalFromFailure(output: string): boolean {
  const head = stripToolFailureNoise(output).slice(0, 240).toLowerCase();
  return head.startsWith("the user declined to approve this call");
}

/** Governance / policy hard deny (`tool_exec` → `denied by {source}: {reason}`). */
export type PolicyDenyKind = "sandbox_read_only" | "run_read_only_toolset" | "generic";

export interface PolicyDenyInfo {
  kind: PolicyDenyKind;
  /** Runtime reason (English); UI maps `kind` to i18n, keeps this for tooltip. */
  reason: string;
}

export function parsePolicyDenyFromFailure(output: string): PolicyDenyInfo | null {
  const head = stripToolFailureNoise(output).trim();
  const m = head.match(/^denied by [^:]+(?::[^:]+)*:\s*(.+)$/is);
  if (!m?.[1]) return null;
  const reason = m[1].trim();
  const lower = reason.toLowerCase();
  if (lower.includes("sandbox is read-only")) {
    return { kind: "sandbox_read_only", reason };
  }
  if (lower.includes("run is in read-only mode")) {
    return { kind: "run_read_only_toolset", reason };
  }
  return { kind: "generic", reason };
}

/** Synthetic output from `closeOpenItems` when the run ends before the tool completes. */
export type RunTerminatedBeforeToolStatus = "cancelled" | "failed";

export function parseRunTerminatedBeforeToolFinished(output: string): RunTerminatedBeforeToolStatus | null {
  const head = stripToolFailureNoise(output).trim();
  const m = head.match(/^run (cancelled|failed) before the tool finished$/i);
  if (!m?.[1]) return null;
  const status = m[1].toLowerCase();
  return status === "cancelled" || status === "failed" ? status : null;
}

/**
 * `laji-edit` rejected the whole patch in the validate pass (`PlanError`): every op is planned in
 * memory first, so a rejected call wrote **no file at all**. Runtime output is that error's
 * Display: `patch rejected; no files were changed:` + one line per failing op.
 *
 * UI 口径（2026-10-10）：这一类只在行上标红文件名，不再展示任何说明文字。
 */
export function parsePatchRejectedFromFailure(output: string): boolean {
  return stripToolFailureNoise(output)
    .trimStart()
    .toLowerCase()
    .startsWith("patch rejected; no files were changed");
}

/**
 * 写入门控在 `laji-edit` 之前就退回：单次调用新增内容超限（`MAX_CALL_CONTENT_BYTES`）或根目录
 * 验证产物，Runtime 输出 `rejected: …`。同一次调用的 preview（`preview_patchset` /
 * `WriteFileTool::preview`）已经把**同一条原因**渲染在写入块 body 里（`(will fail) …` /
 * `(patch will fail) …`）。
 *
 * UI 口径（2026-10-11）：与 `patch rejected` 同列 —— 折叠块内已经说全的，块外那行 wire 不再复述。
 * 仓库里只有 `edit_common::run_patchset` / `write_file::invoke` 会产出 `rejected: ` 前缀。
 */
export function parseWriteGateRejectedFromFailure(output: string): boolean {
  return stripToolFailureNoise(output).trimStart().toLowerCase().startsWith("rejected: ");
}
