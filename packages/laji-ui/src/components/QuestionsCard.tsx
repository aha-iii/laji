import { useEffect, useMemo, useRef } from "react";

import {
  formatQuestionAnswers,
  isDuplicateCustomOption,
  parseQuestionAnswers,
  questionSteps,
} from "@laji/client-core/shared/questions";
import type { QuestionStep, QuestionsItem } from "@laji/client-core/shared/model";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import type { HarnessStreamModel } from "../harness-stream-kind";
import { HarnessDetailActions, HarnessDetailLayer } from "./HarnessDetailActions";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { Icon } from "./Icon";
import {
  EMPTY_PAGE_DRAFT,
  forgetQuestionsDraft,
  patchQuestionsDraft,
  questionsDraftKey,
  useQuestionsDraft,
} from "./questions-draft";

export type QuestionsChoice = "answer" | "skip";

interface Props {
  runId: string;
  item: QuestionsItem;
  /** Sticky above composer; hides duplicate in timeline when set. */
  dock?: boolean;
  presentation?: "card" | "harness";
  onDecide(runId: string, callId: string, choice: QuestionsChoice, answer: string): void;
}

const DECISION_KEY: Record<Exclude<QuestionsItem["decision"], "pending">, MessageKey> = {
  answered: "questions.answered",
  skipped: "questions.skipped",
};

/** Badge letter shown in the option circle: positional A/B/C…, independent of the model-authored id. */
export function formatQuestionOptionBadge(index: number): string {
  return String.fromCharCode(65 + (index % 26));
}

/** Models tend to repeat the choice letter inside the label ("A 彻底去掉"); the badge already shows it. */
export function stripOptionLetterPrefix(label: string): string {
  const match = /^[A-Za-z](?:\s+|[.、,，)）:：]\s*)/.exec(label);
  if (!match) return label;
  const rest = label.slice(match[0].length).trim();
  return rest === "" ? label : rest;
}

/** 多选答案的连接符；模型端读到的就是一句话。 */
const MULTI_ANSWER_SEPARATOR = "、";
const NO_IDS: string[] = [];

/** Options as shown while the card is pending: same filter and order as `StepOptions`. */
function visibleChoices(step: QuestionStep): QuestionStep["options"] {
  const customOptionId = step.customOptionId ?? "other";
  return step.allowCustom
    ? step.options.filter((opt) => !isDuplicateCustomOption(opt, customOptionId))
    : step.options;
}

/**
 * Resolved answer row: keep the choice letter and append the option text it stands for.
 * A recorded answer of just "A" (or the option id) is resolved against this step's options,
 * so the card never shows a bare letter with no way to tell what it meant.
 */
export function formatResolvedAnswer(step: QuestionStep, answer: string): string {
  const text = answer.trim();
  if (text === "") return "";
  const choices = visibleChoices(step);
  const index = choices.findIndex(
    (opt) =>
      opt.id === text ||
      opt.label.trim() === text ||
      stripOptionLetterPrefix(opt.label) === text,
  );
  if (index < 0) return text;
  const label = stripOptionLetterPrefix(choices[index]!.label);
  return label === text ? text : `${formatQuestionOptionBadge(index)} · ${label}`;
}

function StepOptions({
  step,
  pending,
  selectedIds,
  custom,
  customRef,
  onSelect,
  onCustomChange,
  onCustomKeyDown,
  onDecideOption,
}: {
  step: QuestionStep;
  pending: boolean;
  /** Checked option ids; `multiSelect` pages keep several, single-choice pages at most one. */
  selectedIds: string[];
  custom: string;
  customRef: React.RefObject<HTMLInputElement | null>;
  onSelect: (id: string) => void;
  onCustomChange: (v: string) => void;
  onCustomKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  onDecideOption: (label: string) => void;
}) {
  const t = useT();
  const customOptionId = step.customOptionId ?? "other";
  const customSelected = selectedIds.includes(customOptionId);
  const choices = visibleChoices(step).map((opt) => ({ ...opt, label: stripOptionLetterPrefix(opt.label) }));

  return (
    <ul
      className="questions-options"
      role="listbox"
      aria-multiselectable={step.multiSelect || undefined}
      aria-label={t("questions.options.aria")}
    >
      {choices.map((opt, index) => {
        const selected = selectedIds.includes(opt.id);
        return (
        <li key={opt.id}>
          <button
            type="button"
            role="option"
            aria-selected={selected}
            className={`questions-option${selected ? " questions-option-selected" : ""}`}
            onClick={() => onSelect(opt.id)}
            // 多选页的双击直提会把其他勾选一并丢掉，所以只留给单选。
            onDoubleClick={() => pending && !step.multiSelect && onDecideOption(opt.label)}
          >
            <span className="questions-option-id">{formatQuestionOptionBadge(index)}</span>
            <span className="questions-option-label">{opt.label}</span>
          </button>
        </li>
        );
      })}
      {step.allowCustom && (
        <li>
          <div
            role="option"
            aria-selected={customSelected}
            tabIndex={pending ? 0 : -1}
            className={`questions-option questions-option-custom${customSelected ? " questions-option-selected" : ""}`}
            onClick={() => {
              if (!customSelected || step.multiSelect) onSelect(customOptionId);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect(customOptionId);
              }
            }}
          >
            <span className="questions-option-id">{formatQuestionOptionBadge(choices.length)}</span>
            {customSelected && pending ? (
              <input
                ref={customRef}
                type="text"
                className="questions-option-inline-input"
                value={custom}
                onChange={(e) => onCustomChange(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  onCustomKeyDown(e);
                }}
                placeholder={t("questions.other.placeholder")}
                onClick={(e) => e.stopPropagation()}
                spellCheck={false}
                aria-label={t("questions.other.aria")}
              />
            ) : (
              <span className="questions-option-label">{t("questions.other")}</span>
            )}
          </div>
        </li>
      )}
    </ul>
  );
}

/** Cursor-style clarification card: paginated steps, custom answer, skip. */
export function QuestionsCard({ runId, item, dock = false, presentation = "card", onDecide }: Props) {
  const t = useT();
  const useHarness = presentation === "harness" || dock;
  const pending = item.decision === "pending";
  const steps = useMemo(() => questionSteps(item), [item]);
  // 同一道提问会同时出现在时间线和右下角卡片里，草稿按 callId 共享，两边的勾选/页码/已答页一起动。
  const draftKey = questionsDraftKey(runId, item.callId);
  const draft = useQuestionsDraft(draftKey);
  const { page, answers, collapsed } = draft;
  // 草稿只存用户碰过的页，缺的页在渲染时补空行，不写回 store（写回会让两张卡互相触发）。
  const pageSelections = useMemo(
    () => steps.map((_, i) => draft.selections[i] ?? EMPTY_PAGE_DRAFT),
    [steps, draft.selections],
  );
  const gotoPage = (next: number | ((current: number) => number)) =>
    patchQuestionsDraft(draftKey, (prev) => ({
      ...prev,
      page: typeof next === "function" ? next(prev.page) : next,
    }));
  const setAnswers = (next: string[]) =>
    patchQuestionsDraft(draftKey, (prev) => ({ ...prev, answers: next }));
  /** Dock 收起态：只留单行 pill，把上方时间线让出来（仅 Composer dock 提供）。 */
  const toggleCollapsed = () =>
    patchQuestionsDraft(draftKey, (prev) => ({ ...prev, collapsed: !prev.collapsed }));
  const customRef = useRef<HTMLInputElement>(null);

  // 裁决后两边都会走 resolved 分支，草稿留住也没人看了。
  useEffect(() => {
    if (!pending) forgetQuestionsDraft(draftKey);
  }, [draftKey, pending]);

  const step = steps[page] ?? steps[0]!;
  const selectedIds = pageSelections[page]?.selectedIds ?? NO_IDS;
  const custom = pageSelections[page]?.custom ?? "";
  const customOptionId = step.customOptionId ?? "other";
  const customSelected = selectedIds.includes(customOptionId);

  const patchPageSelection = (patch: Partial<{ selectedIds: string[]; custom: string }>) => {
    patchQuestionsDraft(draftKey, (prev) => ({
      ...prev,
      selections: steps.map((_, i) => {
        const row = prev.selections[i] ?? EMPTY_PAGE_DRAFT;
        return i === page ? { ...row, ...patch } : row;
      }),
    }));
  };
  /** 多选页点一下就是勾/取消，单选页始终只留一个（旧行为）。 */
  const selectOption = (id: string) => {
    if (!step.multiSelect) {
      patchPageSelection({ selectedIds: [id] });
      return;
    }
    const cur = pageSelections[page]?.selectedIds ?? NO_IDS;
    patchPageSelection({
      selectedIds: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id],
    });
  };
  const totalPages = steps.length;
  const isLastPage = page >= totalPages - 1;

  const resolvedAnswers = useMemo(
    () => parseQuestionAnswers(item.answer ?? undefined, steps.length),
    [item.answer, steps.length],
  );

  useEffect(() => {
    if (customSelected && pending) customRef.current?.focus();
  }, [customSelected, customOptionId, pending, page]);

  const answerForStep = (stepIdx: number, ids: readonly string[], customText: string): string | null => {
    const s = steps[stepIdx];
    if (!s || ids.length === 0) return null;
    const cid = s.customOptionId ?? "other";
    const parts: string[] = [];
    for (const id of ids) {
      if (id === cid) {
        const text = customText.trim();
        if (text !== "") parts.push(text);
        continue;
      }
      const opt = s.options.find((o) => o.id === id);
      parts.push(opt ? stripOptionLetterPrefix(opt.label) : id);
    }
    return parts.length === 0 ? null : parts.join(MULTI_ANSWER_SEPARATOR);
  };

  const submitPage = () => {
    const ans = answerForStep(page, selectedIds, custom);
    if (!ans) return;
    // 没答过的页要占位，不能删掉：从第 2 页直接点「继续」时，`answers` 里只有第 1 页以前的内容，
    // 缺一页就把页码挤错位了。
    const nextAnswers = [...Array.from({ length: page }, (_, i) => answers[i] ?? ""), ans];
    if (!isLastPage) {
      setAnswers(nextAnswers);
      gotoPage((p) => p + 1);
      return;
    }
    onDecide(runId, item.callId, "answer", formatQuestionAnswers(nextAnswers, totalPages));
  };

  const onCustomKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submitPage();
    }
  };

  if (useHarness) {
    if (!pending) {
      const headModel: HarnessStreamModel = {
        cat: "questions",
        tagLabel: "Questions",
        name: item.decision === "skipped" ? t("questions.skipped") : t("questions.answered"),
        live: false,
      };
      const rawAnswer = item.answer?.trim() ?? "";
      const fallbackAnswer = rawAnswer
        ? steps[0]
          ? formatResolvedAnswer(steps[0], rawAnswer)
          : rawAnswer
        : t("questions.skipped");
      const resolvedDetail = (
        <HarnessDetailLayer>
          <div className="questions-resolved questions-resolved-harness">
            {steps.map((s, idx) => {
              const ans = resolvedAnswers[idx]?.trim() ?? "";
              const prompt = s.prompt?.trim() ?? "";
              return (
                <div key={idx} className="questions-resolved-step">
                  {prompt ? <p className="questions-prompt">{s.prompt}</p> : null}
                  {ans ? <p className="questions-resolved-answer">{formatResolvedAnswer(s, ans)}</p> : null}
                  {!prompt && !ans && item.decision === "skipped" ? (
                    <p className="questions-resolved-answer questions-resolved-answer--muted">{t("questions.skipped")}</p>
                  ) : null}
                </div>
              );
            })}
            {steps.every((s, idx) => !(s.prompt?.trim()) && !(resolvedAnswers[idx]?.trim())) &&
            (item.answer?.trim() || item.decision === "skipped") ? (
              <p className="questions-resolved-answer">
                {fallbackAnswer}
              </p>
            ) : null}
          </div>
        </HarnessDetailLayer>
      );

      if (!dock) {
        return (
          <details
            className="interaction-harness-unit questions-harness-block questions-harness-block--collapsible activity-stream-reasoning"
            role="group"
            aria-label={t("questions.aria")}
          >
            <summary className="questions-harness-summary">
              <HarnessStreamRow model={headModel} className="questions-harness-summary-row" />
              <Icon name="chevron" size={12} className="chev stream-row-lead" />
            </summary>
            {resolvedDetail}
          </details>
        );
      }

      return (
        <div className="interaction-harness-unit questions-harness-block" role="group" aria-label={t("questions.aria")}>
          <HarnessStreamRow model={headModel} />
          {resolvedDetail}
        </div>
      );
    }

    const headModel: HarnessStreamModel = {
      cat: "questions",
      tagLabel: "Questions",
      name: step.prompt,
      meta: totalPages > 1 ? t("questions.page", { current: page + 1, total: totalPages }) : undefined,
      live: true,
    };
    const foldable = dock;
    const folded = foldable && collapsed;

    const headRow = (
      <HarnessStreamRow
        model={headModel}
        shimmerName={!folded}
        bodyClassName={foldable ? "harness-stream-body--questions-fold" : undefined}
      />
    );
    /** 收起后仍留在 Composer 上方的那一行：题干 + 待回答徽标 + 展开。 */
    const foldRow = foldable ? (
      <div className="questions-harness-head-row">
        {headRow}
        {folded ? <span className="questions-harness-badge">{t("questions.pending")}</span> : null}
        <button
          type="button"
          className="questions-harness-fold"
          aria-expanded={!folded}
          onClick={toggleCollapsed}
        >
          <Icon name="chevron" size={12} className="questions-harness-fold-chev" />
          <span>{t(folded ? "questions.expand" : "questions.collapse")}</span>
        </button>
      </div>
    ) : null;

    if (folded) {
      return (
        <div
          className="interaction-harness-unit questions-harness-block questions-harness-collapsed"
          role="group"
          aria-label={t("questions.aria")}
        >
          {foldRow}
        </div>
      );
    }

    return (
      <div
        className="interaction-harness-unit questions-harness-block questions-harness-pending"
        role="group"
        aria-label={t("questions.aria")}
      >
        {foldable ? foldRow : headRow}
        <HarnessDetailLayer>
          {totalPages > 1 ? (
            <div className="questions-pager questions-pager-harness" aria-label={t("questions.page.aria")}>
              <button
                type="button"
                className="questions-pager-btn"
                disabled={page === 0}
                aria-label={t("questions.page.prev")}
                onClick={() => gotoPage((p) => Math.max(0, p - 1))}
              >
                <Icon name="chevron" size={12} className="questions-pager-chev-left" />
              </button>
              <span className="questions-pager-label">{t("questions.page", { current: page + 1, total: totalPages })}</span>
              <button
                type="button"
                className="questions-pager-btn"
                disabled={page >= totalPages - 1}
                aria-label={t("questions.page.next")}
                onClick={() => gotoPage((p) => Math.min(totalPages - 1, p + 1))}
              >
                <Icon name="chevron" size={12} />
              </button>
            </div>
          ) : null}
          <StepOptions
            step={step}
            pending={pending}
            selectedIds={selectedIds}
            custom={custom}
            customRef={customRef}
            onSelect={selectOption}
            onCustomChange={(v) => patchPageSelection({ custom: v })}
            onCustomKeyDown={onCustomKeyDown}
            onDecideOption={(label) => onDecide(runId, item.callId, "answer", label)}
          />
          <HarnessDetailActions
            actions={[
              {
                key: "submit",
                label: t("questions.continue"),
                variant: "primary",
                disabled: answerForStep(page, selectedIds, custom) === null,
                onClick: submitPage,
              },
              {
                key: "skip",
                label: t("questions.skip"),
                onClick: () => onDecide(runId, item.callId, "skip", ""),
              },
            ]}
          />
        </HarnessDetailLayer>
      </div>
    );
  }

  return (
    <div
      className={`questions questions-${item.decision}${pending ? " questions-pending" : ""}${dock ? " questions-dock" : ""}`}
      role="group"
      aria-label={t("questions.aria")}
    >
      <div className="questions-head">
        <span className="questions-title">{t("questions.title")}</span>
        {pending && totalPages > 1 ? (
          <div className="questions-pager" aria-label={t("questions.page.aria")}>
            <button
              type="button"
              className="questions-pager-btn"
              disabled={page === 0}
              aria-label={t("questions.page.prev")}
              onClick={() => gotoPage((p) => Math.max(0, p - 1))}
            >
              <Icon name="chevron" size={12} className="questions-pager-chev-left" />
            </button>
            <span className="questions-pager-label">{t("questions.page", { current: page + 1, total: totalPages })}</span>
            <button
              type="button"
              className="questions-pager-btn"
              disabled={page >= totalPages - 1}
              aria-label={t("questions.page.next")}
              onClick={() => gotoPage((p) => Math.min(totalPages - 1, p + 1))}
            >
              <Icon name="chevron" size={12} />
            </button>
          </div>
        ) : !pending ? (
          <span className={`questions-status questions-status-${item.decision}`}>
            {item.decision === "skipped" ? t("questions.skipped") : t("questions.answered")}
          </span>
        ) : null}
      </div>

      {pending ? (
        <>
          <p className="questions-prompt">{step.prompt}</p>
          <StepOptions
            step={step}
            pending={pending}
            selectedIds={selectedIds}
            custom={custom}
            customRef={customRef}
            onSelect={selectOption}
            onCustomChange={(v) => patchPageSelection({ custom: v })}
            onCustomKeyDown={onCustomKeyDown}
            onDecideOption={(label) => onDecide(runId, item.callId, "answer", label)}
          />
          <div className="questions-actions">
            <button type="button" className="btn btn-link questions-skip" onClick={() => onDecide(runId, item.callId, "skip", "")}>
              {t("questions.skip")}
            </button>
            <button
              type="button"
              className="btn btn-build"
              disabled={answerForStep(page, selectedIds, custom) === null}
              onClick={submitPage}
            >
              {t("questions.continue")} <Icon name="enter" size={12} />
            </button>
          </div>
        </>
      ) : (
        <div className="questions-resolved">
          {steps.map((s, idx) => {
            const ans = resolvedAnswers[idx]?.trim() ?? "";
            return (
              <div key={idx} className="questions-resolved-step">
                <p className="questions-prompt">{s.prompt}</p>
                {ans ? <p className="questions-resolved-answer">{formatResolvedAnswer(s, ans)}</p> : null}
              </div>
            );
          })}
        </div>
      )}

      {!pending && item.decision !== "pending" && (
        <span className="visually-hidden">{t(DECISION_KEY[item.decision])}</span>
      )}
    </div>
  );
}
