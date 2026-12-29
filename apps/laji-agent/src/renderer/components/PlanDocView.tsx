// Right-panel plan document: full Markdown (Cursor-style) with optional edit + Build.

import { useCallback, useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import { Markdown } from "@nerve-ext/webview/components/Markdown";
import { PlanStepList } from "@nerve-ext/webview/components/PlanStepList";
import { parsePlanDetailMarkdown, parsePlanSteps, replacePlanCheckboxSteps } from "@nerve-ext/webview/run-activity";
import type { PlanChoice } from "@laji/client-core/shared/messages";

import { useT } from "../i18n";
import type { OpenDoc } from "../state/desktop";
import { PlanMarkdownEditor } from "./PlanMarkdownEditor";

type PlanDoc = Extract<OpenDoc, { kind: "plan" }>;

const CHECKBOX_RE = /^\s*[-*]\s+\[[ xX]\]\s+/;
const TODO_HEADING_RE = /^\s{0,3}#{1,6}\s+(todos?|待办事项|待办|执行步骤)\s*$/i;

/**
 * 编辑态把文档里的 todos 块剥掉：todos 只在下方清单里编辑，
 * 否则同一份内容会在编辑器里和清单里各出现一次。
 */
function stripTodoBlock(markdown: string): string {
  const lines = markdown.split("\n");
  const dropped = new Set<number>();
  lines.forEach((line, i) => {
    if (!CHECKBOX_RE.test(line)) return;
    dropped.add(i);
    // 紧贴在 todos 块前面的「## TODOS」小标题跟着一起收走。
    for (let j = i - 1; j >= 0; j -= 1) {
      if (!lines[j]?.trim()) continue;
      if (TODO_HEADING_RE.test(lines[j] ?? "")) dropped.add(j);
      break;
    }
  });
  if (dropped.size === 0) return markdown;
  return lines
    .filter((_, i) => !dropped.has(i))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface Props {
  doc: PlanDoc;
  onDraftChange(draftMarkdown: string): void;
  onSetEditing(editing: boolean): void;
  onDecide(runId: string, callId: string, choice: PlanChoice, editedPlan: string): void;
  onOpenFile?(path: string): void;
}

export function PlanDocView({ doc, onDraftChange, onSetEditing, onDecide, onOpenFile }: Props) {
  const t = useT();
  const pending = doc.decision === "pending";
  // 待审期间展示的是草稿：todos 清单、文档、Build 提交的内容必须是同一份，
  // 否则退出编辑后会看到一个与草稿不一致的清单，像改动丢了。
  const planMarkdown = pending ? doc.draftMarkdown : doc.markdown;
  const planDetailMarkdown = parsePlanDetailMarkdown(planMarkdown);
  const hasPlanSteps = parsePlanSteps(planMarkdown).length > 0;
  const hasPlanDetail = planDetailMarkdown.length > 0;
  /** 清单上的直接修改：不切进编辑器，但 Build 时同样走「编辑后执行」。 */
  const [stepsEdited, setStepsEdited] = useState(false);
  useEffect(() => setStepsEdited(false), [doc.runId, doc.callId, doc.markdown]);

  const applySteps = useCallback(
    (steps: string[]) => {
      const base = pending ? doc.draftMarkdown : doc.markdown;
      // 与编辑态编辑器同一套收口：明细（去掉 todos 块）+ 清单，避免两种写法各留一份。
      onDraftChange(replacePlanCheckboxSteps(stripTodoBlock(base), steps));
      setStepsEdited(true);
    },
    [doc.draftMarkdown, doc.markdown, onDraftChange, pending],
  );

  const build = useCallback(() => {
    // 退出编辑也保留草稿（铅笔是查看/编辑切换，不是回滚），所以比较与 editing 无关。
    const draftChanged = doc.draftMarkdown.trim() !== doc.markdown.trim();
    if (stepsEdited || draftChanged) {
      onDecide(doc.runId, doc.callId, "edit", doc.draftMarkdown);
    } else {
      onDecide(doc.runId, doc.callId, "approve", "");
    }
    onSetEditing(false);
  }, [doc, onDecide, onSetEditing, stepsEdited]);

  return (
    <div className="nd-plan-doc">
      <div className="nd-plan-doc-toolbar">
        <nav className="nd-plan-doc-crumb" aria-label={t("plan.doc.crumbAria")}>
          <span className="nd-plan-doc-crumb-root">{t("plan.doc.plans")}</span>
          <Icon name="chevron" size={10} className="nd-plan-doc-crumb-sep" aria-hidden />
          <span className="nd-plan-doc-crumb-title" title={doc.title}>
            {doc.title}
          </span>
        </nav>
        {doc.building ? (
          <span className="nd-plan-doc-building-badge">
            <span className="spinner nd-plan-doc-building-spin" aria-hidden />
            {t("plan.doc.executing")}
          </span>
        ) : null}
        {pending ? (
          <button
            type="button"
            className={`ant-btn ant-btn-sm nd-plan-doc-edit${doc.editing ? " nd-plan-doc-edit-active" : ""}`}
            title={doc.editing ? t("plan.doc.cancelEdit") : t("plan.doc.edit")}
            aria-label={doc.editing ? t("plan.doc.cancelEdit") : t("plan.doc.editAria")}
            onClick={() => onSetEditing(!doc.editing)}
          >
            <Icon name={doc.editing ? "check" : "pencil"} size={12} />
          </button>
        ) : null}
        {pending ? (
          <button
            type="button"
            className="ant-btn ant-btn-sm nd-plan-doc-build"
            disabled={doc.editing && doc.draftMarkdown.trim() === ""}
            onClick={build}
          >
            {t("plan.doc.build")} <Icon name="enter" size={12} />
          </button>
        ) : null}
      </div>
      <div className="nd-plan-doc-body">
        {doc.editing && pending ? (
          <>
            <div className="nd-plan-doc-live">
              <PlanMarkdownEditor
                key={doc.id}
                value={stripTodoBlock(doc.draftMarkdown)}
                onChange={(next) => onDraftChange(replacePlanCheckboxSteps(next, parsePlanSteps(doc.draftMarkdown)))}
              />
            </div>
            {hasPlanSteps ? (
              // 编辑态下 todos 仍然是可以直接改的清单：它写回同一份草稿，再由编辑器同步吞下。
              <div className="nd-plan-doc-todos nd-plan-doc-todos-live">
                <h4 className="nd-plan-doc-todos-title">
                  {t("plan.todos.title")}
                  {stepsEdited ? <span className="nd-plan-doc-todos-edited">{t("plan.todos.edited")}</span> : null}
                </h4>
                <PlanStepList
                  markdown={doc.draftMarkdown}
                  pending={pending}
                  todos={doc.planTodos}
                  editable
                  onStepsChange={applySteps}
                />
              </div>
            ) : null}
          </>
        ) : (
          <>
            {hasPlanDetail ? (
              <div className="nd-plan-doc-md">
                <Markdown text={planDetailMarkdown} streaming={false} onOpenFile={onOpenFile} />
              </div>
            ) : null}
            {hasPlanSteps ? (
              <div className="nd-plan-doc-todos">
                <h4 className="nd-plan-doc-todos-title">
                  {t("plan.todos.title")}
                  {stepsEdited ? <span className="nd-plan-doc-todos-edited">{t("plan.todos.edited")}</span> : null}
                </h4>
                <PlanStepList
                  markdown={planMarkdown}
                  pending={pending}
                  todos={doc.planTodos}
                  editable={pending}
                  onStepsChange={applySteps}
                />
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
