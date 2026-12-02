import type { QuestionStep, QuestionsItem } from "./model";

/** Model may emit its own "其他…" row; UI renders one custom row when `allowCustom` is on. */
export function isDuplicateCustomOption(
  opt: { id: string; label: string },
  customOptionId: string,
): boolean {
  const id = opt.id.trim().toLowerCase();
  const cid = customOptionId.trim().toLowerCase();
  if (id === cid) return true;
  const label = opt.label.trim();
  if (/^(其他|其它)\s*[路径方式]?/u.test(label)) return true;
  if (/^(其他|其它|other)\b/ui.test(label)) return true;
  if (/我来说明|自行说明|custom/i.test(label)) return true;
  return false;
}

/** Legacy single-prompt items become a one-step wizard. */
export function questionSteps(item: QuestionsItem): QuestionStep[] {
  if (item.steps && item.steps.length > 0) return item.steps;
  return [
    {
      prompt: item.prompt,
      options: item.options,
      allowCustom: item.allowCustom,
      customOptionId: item.customOptionId,
      multiSelect: item.multiSelect ?? false,
    },
  ];
}

/** Multi-step answers serialized for `question_answer`. */
export function formatQuestionAnswers(answers: string[], stepCount = answers.length): string {
  // 实例只知道自己收过哪几页：从第 2 页就开始答的人 `answers` 是稀疏的，直接串起来会把
  // 前面未答的页当不存在，交付给模型的就只有最后一页。按总页数补空，页码永远对得上。
  const count = Math.max(stepCount, answers.length);
  if (count <= 1) return answers[0] ?? "";
  return JSON.stringify(
    Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i), answers[i] ?? ""])),
  );
}

/** Deserialize multi-step answers from `questions_resolved.answer`. */
export function parseQuestionAnswers(raw: string | undefined, stepCount: number): string[] {
  const text = raw?.trim() ?? "";
  if (text === "" || stepCount <= 0) return [];
  if (stepCount === 1) return [text];
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      return Array.from({ length: stepCount }, (_, i) => {
        const v = obj[String(i)] ?? obj[i];
        return typeof v === "string" ? v : "";
      });
    }
  } catch {
    // legacy plain-text single answer
  }
  return [text];
}
