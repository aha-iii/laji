import { useEffect, useState } from "react";

import type { TodoEntry } from "@laji/client-core/shared/events";
import { parsePlanSteps, truncatePlanStepPreview } from "../run-activity";
import { useT } from "../i18n";
import { Icon } from "./Icon";

interface Props {
  markdown: string;
  /** When false, steps are shown as a static checklist (plan already approved). */
  pending?: boolean;
  /** Chat card: one line per step; full text in the right plan panel. */
  preview?: boolean;
  /** Live checklist after Build; syncs completion with the chat TodoPanel. */
  todos?: readonly TodoEntry[];
  /** Directly editable checklist (plan doc, pending): rename / add / remove steps. */
  editable?: boolean;
  /** Fires the full next step list; the caller rewrites the plan markdown. */
  onStepsChange?: (steps: string[]) => void;
}

function stepVisualState(
  index: number,
  pending: boolean,
  todos: readonly TodoEntry[] | undefined,
): "pending" | "active" | "done" {
  const todo = todos?.[index];
  if (todo) {
    if (todo.status === "completed" || todo.status === "cancelled") return "done";
    if (todo.status === "in_progress") return "active";
    return "pending";
  }
  return pending ? "pending" : "pending";
}

/** Checkbox-style plan steps (Cursor / plan-mode-redesign.html). */
export function PlanStepList({
  markdown,
  pending = false,
  preview = false,
  todos,
  editable = false,
  onStepsChange,
}: Props) {
  const t = useT();
  const [draft, setDraft] = useState<string[] | null>(null);
  const parsed = parsePlanSteps(markdown);
  // 编辑中的中间态留在本地，prop 变化（切了别的计划 / 决议回到 pending）才回到解析结果。
  useEffect(() => setDraft(null), [markdown]);
  if (parsed.length === 0) return null;

  const steps = editable ? (draft ?? parsed) : parsed;
  const commit = (next: string[]) => {
    setDraft(next);
    onStepsChange?.(next.filter((s) => s.trim() !== ""));
  };

  return (
    <ol className={`plan-todos${preview ? " plan-todos-preview" : ""}`} aria-label={t("plan.todos.aria")}>
      {steps.map((text, i) => {
        const state = stepVisualState(i, pending, todos);
        return (
          <li key={i} className={`plan-todo plan-todo-${state}`}>
            <span className="plan-todo-check" aria-hidden>
              {state === "done" ? <Icon name="check" size={10} /> : null}
              {state === "active" ? <span className="spinner plan-todo-check-spin" /> : null}
            </span>
            {editable ? (
              <>
                <input
                  type="text"
                  className="plan-todo-edit"
                  value={text}
                  aria-label={t("plan.todos.stepAria")}
                  onChange={(e) => commit(steps.map((s, j) => (j === i ? e.target.value : s)))}
                />
                <button
                  type="button"
                  className="plan-todo-remove"
                  title={t("plan.todos.remove")}
                  aria-label={t("plan.todos.remove")}
                  disabled={steps.length <= 1}
                  onClick={() => commit(steps.filter((_, j) => j !== i))}
                >
                  <Icon name="x" size={12} />
                </button>
              </>
            ) : (
              <span className={`plan-todo-text${preview ? " plan-todo-text-preview" : ""}`} title={preview ? text : undefined}>
                {preview ? truncatePlanStepPreview(text) : text}
              </span>
            )}
          </li>
        );
      })}
      {editable ? (
        <li className="plan-todo plan-todo-add">
          <button type="button" className="plan-todo-add-btn" onClick={() => commit([...steps, ""])}>
            <Icon name="plus" size={12} /> {t("plan.todos.add")}
          </button>
        </li>
      ) : null}
    </ol>
  );
}
