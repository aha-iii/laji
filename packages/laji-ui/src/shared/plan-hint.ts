/** Heuristic: long or multi-step prompts benefit from Plan mode before Auto execution. */
export function suggestPlanMode(text: string): boolean {
  const t = text.trim();
  if (t.length < 100) return false;
  if (/[\n\r].{40,}/.test(t) && t.length >= 160) return true;
  return /重构|架构|迁移|多文件|refactor|redesign|migration|implement.{0,20}(across|multiple)|step-by-step/i.test(t);
}
