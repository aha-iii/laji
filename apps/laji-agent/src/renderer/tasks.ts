// Bottom task bar store: every long-running git operation publishes a task here
// so the window bottom shows what is happening *while* it happens, instead of a
// toast only when it is already over (the "clicked and nothing moved" problem).
//
// The bar is deliberately transient: no task → zero height, so a chat-first
// window does not pay 24px of permanent chrome for an idle widget.

export type TaskStatus = "running" | "done" | "failed" | "cancelled";

export interface TaskItem {
  id: string;
  /** One line, already localized by the caller ("正在拉取 origin/dev…"). */
  label: string;
  status: TaskStatus;
  /** 0..1 when a stage is known; null → indeterminate (git gives no percentage). */
  progress: number | null;
  /** Failure text / extra stage hint shown on hover. */
  detail?: string;
  /** Reveal is delayed so sub-200ms operations never flash a bar. */
  visible: boolean;
  startedAt: number;
  /** Present when the operation can actually be aborted. */
  cancel?: () => void;
}

export interface TaskHandle {
  readonly id: string;
  /** True once the user hit ✕ — the caller should drop the operation's result. */
  readonly cancelled: boolean;
  setLabel(text: string): void;
  setProgress(value: number | null): void;
  setDetail(text: string | undefined): void;
  /** Register the abort hook; the ✕ only appears when one is registered. */
  onCancel(fn: () => void): void;
  finish(status?: Exclude<TaskStatus, "running">, detail?: string): void;
}

/** Bar slides in only when the operation outlives a human "did that click land?" beat. */
const REVEAL_DELAY_MS = 220;
/** How long a finished task lingers (success is short, failure stays readable). */
const DONE_LINGER_MS = 900;
const FAILED_LINGER_MS = 3600;
const CANCELLED_LINGER_MS = 1200;

const items: TaskItem[] = [];
const listeners = new Set<() => void>();
let snapshot: readonly TaskItem[] = [];
let seq = 0;

function publish(): void {
  snapshot = items.slice();
  for (const listener of listeners) listener();
}

export function subscribeTasks(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getTasks(): readonly TaskItem[] {
  return snapshot;
}

function patch(id: string, next: Partial<TaskItem>): void {
  const index = items.findIndex((t) => t.id === id);
  if (index < 0) return;
  items[index] = { ...items[index]!, ...next };
  publish();
}

function remove(id: string): void {
  const index = items.findIndex((t) => t.id === id);
  if (index < 0) return;
  items.splice(index, 1);
  publish();
}

/**
 * Start a task; returns a handle to rename it per stage, report progress and
 * finish it. Safe to finish twice (the first terminal state wins).
 */
export function beginTask(label: string): TaskHandle {
  const id = `task-${++seq}`;
  const item: TaskItem = {
    id,
    label,
    status: "running",
    progress: null,
    visible: false,
    startedAt: Date.now(),
  };
  items.push(item);
  publish();

  const revealTimer = window.setTimeout(() => {
    if (items.some((t) => t.id === id && t.status === "running")) patch(id, { visible: true });
  }, REVEAL_DELAY_MS);

  let cancelled = false;

  return {
    id,
    get cancelled() {
      return cancelled;
    },
    setLabel(text) {
      patch(id, { label: text });
    },
    setProgress(value) {
      patch(id, { progress: value === null ? null : Math.max(0, Math.min(1, value)) });
    },
    setDetail(text) {
      patch(id, { detail: text });
    },
    onCancel(fn) {
      patch(id, { cancel: fn });
    },
    finish(status = "done", detail) {
      const current = items.find((t) => t.id === id);
      if (!current || current.status !== "running") return;
      window.clearTimeout(revealTimer);
      cancelled = status === "cancelled";
      // A cancelled task never had a visible bar (or leaves immediately): the
      // click already produced its own feedback (the bar disappearing).
      const linger = status === "done" ? DONE_LINGER_MS : status === "failed" ? FAILED_LINGER_MS : CANCELLED_LINGER_MS;
      patch(id, { status, detail, visible: status === "cancelled" ? false : true, progress: status === "done" ? 1 : current.progress });
      window.setTimeout(() => remove(id), linger);
    },
  };
}

/** Cancel every running task (Escape on the bar / app shutdown). */
export function cancelAllTasks(): void {
  for (const task of items.slice()) {
    if (task.status !== "running") continue;
    task.cancel?.();
  }
}

// Dev-only handle so the UI-capture harness (and the console) can drive the bar
// without a real git remote. Stripped from production bundles.
if (import.meta.env.DEV) {
  (window as unknown as { __lajiTasks?: unknown }).__lajiTasks = { beginTask, cancelAllTasks, getTasks };
}
