import { useEffect, useState } from "react";

import type { TodoEntry } from "@laji/client-core/shared/events";
import { buildTodosGroupHarnessModel } from "../harness-stream-kind";
import { useT } from "../i18n";
import { HarnessDetailLayer } from "./HarnessDetailActions";
import { HarnessStreamRow } from "./HarnessStreamRow";
import { Icon } from "./Icon";

interface Props {
  todos: TodoEntry[];
  terminal?: boolean;
  planTitle?: string | null;
  presentation?: "card" | "harness";
}

export function TodoPanel({ todos, terminal = false, planTitle = null, presentation = "card" }: Props) {
  const t = useT();
  const buildMode = planTitle != null && planTitle !== "";
  const [open, setOpen] = useState(true);
  const [stickyTodos, setStickyTodos] = useState(todos);

  useEffect(() => {
    if (todos.length > 0) setStickyTodos(todos);
    else if (terminal) setStickyTodos([]);
  }, [todos, terminal]);

  const shown = todos.length > 0 ? todos : stickyTodos;
  if (shown.length === 0) return null;

  if (buildMode) {
    return (
      <PlanTodosExec
        todos={shown}
        terminal={terminal}
        planTitle={planTitle}
        presentation={presentation}
      />
    );
  }

  const done = shown.filter((todo) => todo.status === "completed" || todo.status === "cancelled").length;
  const current = shown.find((todo) => todo.status === "in_progress");
  const allDone = done === shown.length;
  // run 已经收尾时，留在 `in_progress` 的步骤是「模型没更新状态」，不是「还在跑」——
  // 继续转圈会让用户以为任务没结束（用户报的「卡里还在转，结论先出来了」）。
  const live = !terminal;

  if (presentation === "harness") {
    const progressLabel = `${done}/${shown.length}`;
    const model = buildTodosGroupHarnessModel({
      progressLabel,
      currentHint: current?.content,
      live: !terminal && !allDone,
    });
    return (
      <details
        className="todos-harness-block"
        open={true}
        aria-label={t("todo.aria")}
      >
        <summary className="todos-harness-summary">
          <Icon name="chevron" size={12} className="write-harness-chev chev" aria-hidden />
          <HarnessStreamRow model={model} className="todos-harness-head" metaShimmer={!terminal && !allDone} />
        </summary>
        <HarnessDetailLayer>
          <ul className="todo-list todo-list-harness">
            {shown.map((todo) => (
              <li key={todo.id} className={`todo todo-${todo.status}`}>
                <TodoMark status={todo.status} live={live} />
                <span className="todo-content">{todo.content}</span>
              </li>
            ))}
          </ul>
        </HarnessDetailLayer>
      </details>
    );
  }

  return (
    <section className={`todo-panel${allDone ? " todo-panel-done" : ""}`} aria-label={t("todo.aria")}>
      <button className="todo-panel-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Icon name="chevron" size={12} className={`chev ${open ? "open" : ""}`} />
        {allDone ? (
          <Icon name="check" size={14} className="todo-panel-head-icon todo-panel-head-icon-done" />
        ) : (
          <Icon name="todoCheck" size={14} className="todo-panel-head-icon" />
        )}
        <span className="todo-panel-title">{t("todo.tasks", { done, total: shown.length })}</span>
        {!allDone && terminal ? (
          <span className="todo-panel-unfinished" title={t("todo.stalled")}>
            {t("todo.unfinished")}
          </span>
        ) : null}
        {!open && current ? (
          <span className="todo-panel-current" title={current.content}>
            {current.content}
          </span>
        ) : null}
        <span className="todo-panel-progress-wrap">
          <span
            className="todo-progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={shown.length}
            aria-valuenow={done}
          >
            <span style={{ width: `${(done / shown.length) * 100}%` }} />
          </span>
        </span>
      </button>
      {open ? (
        <ul className="todo-list">
          {shown.map((todo) => (
            <li key={todo.id} className={`todo todo-${todo.status}`}>
              <TodoMark status={todo.status} live={live} />
              <span className="todo-content">{todo.content}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function PlanTodosExec({
  todos,
  terminal,
  planTitle,
  presentation = "card",
}: {
  todos: TodoEntry[];
  terminal: boolean;
  planTitle: string;
  presentation?: "card" | "harness";
}) {
  const t = useT();
  const done = todos.filter((todo) => todo.status === "completed" || todo.status === "cancelled").length;
  const allDone = done === todos.length;
  const running = !terminal && !allDone;
  const pct = todos.length > 0 ? Math.round((done / todos.length) * 100) : 0;
  const current = todos.find((todo) => todo.status === "in_progress");
  const [open, setOpen] = useState(true);

  if (presentation === "harness") {
    const progressLabel = `${done}/${todos.length}`;
    const model = buildTodosGroupHarnessModel({
      progressLabel,
      currentHint: current?.content ?? planTitle,
      live: running,
    });
    return (
      <details className="todos-harness-block todos-harness-block--plan" open aria-label={planTitle}>
        <summary className="todos-harness-summary">
          <Icon name="chevron" size={12} className="write-harness-chev chev" aria-hidden />
          <HarnessStreamRow model={model} className="todos-harness-head" metaShimmer={!terminal && !allDone} />
        </summary>
        <HarnessDetailLayer>
          <ul className="todo-exec-list todo-list-harness">
            {todos.map((todo) => (
              <li key={todo.id} className={`todo-exec-item todo-exec-${todoExecState(todo.status)}`}>
                <div className="todo-exec-row">
                  <TodoMark status={todo.status} live={running} variant="exec" />
                  <span className="todo-exec-text">{todo.content}</span>
                </div>
              </li>
            ))}
          </ul>
        </HarnessDetailLayer>
      </details>
    );
  }

  return (
    <section
      className={`todos-exec${allDone ? " todos-exec-done" : ""}${open ? " todos-exec-open" : " todos-exec-collapsed"}`}
      aria-label={planTitle ? `${t("todo.aria")}: ${planTitle}` : t("todo.aria")}
    >
      <button type="button" className="todos-exec-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Icon name="chevron" size={12} className={`chev ${open ? "open" : ""}`} />
        <h3 className="todos-exec-title" title={planTitle}>
          {t("todo.execHead")} · {planTitle}
        </h3>
        <span className="todos-exec-progress">{t("build.progress", { done, total: todos.length })}</span>
        <span className={`todos-exec-badge${allDone ? " todos-exec-badge-ok" : running ? " todos-exec-badge-run" : ""}`}>
          {allDone ? t("build.complete") : running ? t("build.running") : t("build.paused")}
        </span>
      </button>
      <div className="todos-exec-progress-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <span className="todos-exec-progress-fill" style={{ width: `${pct}%` }} />
      </div>
      {!open && current ? (
        <div className="todos-exec-current" title={current.content}>
          <TodoMark status={current.status} live={running} variant="exec" />
          <span className="todos-exec-current-text">{current.content}</span>
        </div>
      ) : null}
      {open ? (
        <ul className="todo-exec-list">
          {todos.map((todo) => (
            <li key={todo.id} className={`todo-exec-item todo-exec-${todoExecState(todo.status)}`}>
              <div className="todo-exec-row">
                <TodoMark status={todo.status} live={running} variant="exec" />
                <span className="todo-exec-text">{todo.content}</span>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function todoExecState(status: TodoEntry["status"]): "pending" | "active" | "done" {
  if (status === "completed" || status === "cancelled") return "done";
  if (status === "in_progress") return "active";
  return "pending";
}

function TodoMark({
  status,
  live = true,
  variant = "default",
}: {
  status: TodoEntry["status"];
  live?: boolean;
  variant?: "default" | "exec";
}) {
  const t = useT();
  const exec = variant === "exec";
  switch (status) {
    case "completed":
      return (
        <span className={`todo-mark todo-mark-done${exec ? " todo-exec-chk" : ""}`} aria-label={status}>
          <Icon name="check" size={11} />
        </span>
      );
    case "cancelled":
      return (
        <span className={`todo-mark todo-mark-cancelled${exec ? " todo-exec-chk" : ""}`} aria-label={status}>
          <Icon name="x" size={11} />
        </span>
      );
    case "in_progress":
      // run 已收尾却还挂 in_progress：模型没发最后一次 update_todos。转圈在语义上是「还在跑」，
      // 会让人以为任务没结束，所以这里换成静态虚线圈（`todo-mark-stalled`）+ 悬停说明。
      if (!live) {
        return (
          <span
            className={`todo-mark todo-mark-stalled${exec ? " todo-exec-chk" : ""}`}
            title={t("todo.stalled")}
            aria-label={t("todo.stalled")}
          />
        );
      }
      return <span className={`spinner todo-mark-spinner${exec ? " todo-exec-chk" : ""}`} aria-label={status} />;
    default:
      return <span className={`todo-mark todo-mark-pending${exec ? " todo-exec-chk" : ""}`} aria-label={status} />;
  }
}
