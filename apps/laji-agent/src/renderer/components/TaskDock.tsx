// Bottom-right task dock (third tier of the loading model): a floating capsule
// that never takes layout space, never shifts content and never covers the
// editor body. It appears only while tasks exist, expands into a list on click,
// and lets the user abort a git child process per row or all at once.
//
// First tier (content not there yet) stays inline in the owning pane; second
// tier (single tool window, e.g. refreshing the log) stays in that window's head.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useT } from "../i18n";
import { cancelAllTasks, getTasks, subscribeTasks, type TaskItem } from "../tasks";

function TaskRow({ task }: { task: TaskItem }) {
  const t = useT();
  return (
    <div className={`nd-dock-row is-${task.status}`} title={task.detail ?? task.label}>
      <span className="nd-dock-row-glyph" aria-hidden />
      <span className="nd-dock-row-label">{task.label}</span>
      {task.status === "running" && task.detail !== undefined ? (
        <span className="nd-dock-row-note">{task.detail}</span>
      ) : null}
      <span className="nd-dock-row-track">
        <span
          className="nd-dock-row-fill"
          style={task.progress === null ? undefined : { width: `${Math.round(task.progress * 100)}%` }}
        />
      </span>
      {task.status === "failed" ? (
        <span className="nd-dock-row-flag">{t("task.failed")}</span>
      ) : null}
      {task.status === "cancelled" ? (
        <span className="nd-dock-row-flag">{t("task.cancelled")}</span>
      ) : null}
      {task.status === "running" && task.cancel ? (
        <button
          type="button"
          className="nd-dock-x"
          title={t("task.cancelHint")}
          aria-label={t("task.cancelHint")}
          onClick={() => task.cancel?.()}
        >
          ✕
        </button>
      ) : null}
    </div>
  );
}

export function TaskDock() {
  const tasks = useSyncExternalStore(subscribeTasks, getTasks, getTasks);
  const t = useT();
  const [open, setOpen] = useState(false);
  const dockRef = useRef<HTMLDivElement>(null);
  const announced = useRef(false);

  const running = tasks.filter((task) => task.status === "running");
  const latest = running.length > 0 ? (running[running.length - 1] ?? null) : null;

  // The very first task of a session auto-expands for a beat: it teaches where
  // the dock lives without the user having to discover the capsule.
  useEffect(() => {
    if (latest === null || announced.current) return;
    announced.current = true;
    setOpen(true);
    const timer = window.setTimeout(() => setOpen(false), 1600);
    return () => window.clearTimeout(timer);
  }, [latest]);

  // Click-away closes the panel; an empty dock has nothing to show.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!dockRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  useEffect(() => {
    if (tasks.length === 0) setOpen(false);
  }, [tasks.length]);

  if (tasks.length === 0) return null;

  // Idle pill wording: "all done" (green) only when nothing failed — a failed
  // task must not read as success. The failure stays visible for the whole
  // linger window with its own red state.
  const hasFailed = tasks.some((task) => task.status === "failed");
  const idle = running.length === 0;
  const idleText = hasFailed ? t("task.someFailed") : t("task.allDone");
  // A queued task carries its "排队中" note in `detail`; while running that is
  // the only thing `detail` can hold (failures only land when the row settles).
  const pillText = latest === null ? idleText : latest.detail ?? latest.label;

  return (
    <div className="nd-dock" ref={dockRef}>
      {open ? (
        <div className="nd-dock-panel" role="dialog" aria-label={t("task.panelTitle")}>
          <div className="nd-dock-head">
            <b>{t("task.panelTitle")}</b>
            <span>{t("task.count", { count: tasks.length })}</span>
            <button
              type="button"
              className="nd-dock-close"
              title={t("task.close")}
              aria-label={t("task.close")}
              onClick={() => setOpen(false)}
            >
              ✕
            </button>
          </div>
          <div className="nd-dock-list">
            {tasks.map((task) => (
              <TaskRow key={task.id} task={task} />
            ))}
          </div>
          {running.length > 0 ? (
            <div className="nd-dock-foot">
              <button type="button" onClick={cancelAllTasks}>
                {t("task.cancelAll")}
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        // 面板展开时胶囊必须让位：同一时刻只显示一个（用户点名）。
        <button
          type="button"
          className={`nd-dock-pill${idle ? (hasFailed ? " is-failed" : " is-done") : ""}`}
          aria-expanded={false}
          aria-live="polite"
          onClick={() => setOpen(true)}
        >
          <span className="nd-dock-ring" aria-hidden />
          <span className="nd-dock-text">{pillText}</span>
          {tasks.length > 1 ? <span className="nd-dock-count">{tasks.length}</span> : null}
          <span className="nd-dock-chev" aria-hidden>
            ▴
          </span>
        </button>
      )}
    </div>
  );
}
