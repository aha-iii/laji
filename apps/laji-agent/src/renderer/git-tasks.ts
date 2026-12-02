// Wraps a git mutation in a bottom-bar task: the click immediately produces a
// visible "正在…" row with a progress bar (and a ✕ that really aborts the git
// child process), then the row turns green / red when the call settles.
//
// Only long-running operations are wrapped — local one-shot ops (add/ignore/
// rollback) finish in a few ms and would only flicker; the bar also delays its
// own reveal by 220ms for the same reason.

import type { InvokeParams, InvokeResult } from "../shared/desktop-messages";
import { getLocale, translate } from "./i18n";
import { beginTask } from "./tasks";

/** Abortable git mutations: the main process maps `taskId` → AbortController.
 *  Covers every command that can take real time on a big repo (checkout /
 *  rebase / squash replay thousands of commits). */
export type GitTaskMethod =
  | "git:pull"
  | "git:push"
  | "git:pushTo"
  | "git:pullBranch"
  | "git:commit"
  | "git:checkout"
  | "git:checkoutTag"
  | "git:checkoutSmart"
  | "git:checkoutForce"
  | "git:cherryPick"
  | "git:revert"
  | "git:merge"
  | "git:rebaseOnto"
  | "git:resetMixed"
  | "git:dropCommit"
  | "git:squashCommit"
  | "git:rewordCommit"
  | "git:undoSquash";

/** Thrown when the user hits ✕ — callers show this as an info toast, not a failure. */
export class TaskCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskCancelledError";
  }
}

/** Lets a focused UI (e.g. the push dialog) offer its own cancel button with
 *  the exact same effect as the dock's ✕, instead of sending the user hunting
 *  for a pill in the window corner. */
export interface GitTaskController {
  cancel(): void;
  isCancelled(): boolean;
}

let seq = 0;

/** One git child process per command kind: a second click on the same
 *  operation while it is still running joins the existing task instead of
 *  spawning a rival process that dies on `.git/index.lock` — which looked like
 *  "an error popped up, but the operation is still running". */
const activeByMethod = new Map<string, Promise<unknown>>();

/** git's `index.lock` is a single global resource: two *different* mutations at
 *  the same time (checkout while a rebase runs) collide on it exactly like a
 *  double click does, and git's failure is what the user reads as "报错了但好像
 *  又正常" — the loser aborts, the winner completes. Mutations are therefore
 *  serialized: the later click queues behind the running one and says so. */
let queue: Promise<unknown> = Promise.resolve();
/** Mutations handed to `gitTask` that have not settled yet (running + queued).
 *  Counted synchronously so a newcomer knows whether it is first in line. */
let pending = 0;

function enqueue<T>(run: () => Promise<T>): Promise<T> {
  const next = queue.then(run, run);
  queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * Run an abortable git mutation under the bottom task bar.
 * `label` is already localized at the call site; `cancelledText` is the toast
 * text produced when the user aborts (e.g. "操作已取消").
 */
export async function gitTask<M extends GitTaskMethod>(
  method: M,
  label: string,
  params: InvokeParams<M>,
  cancelledText: string,
  onController?: (controller: GitTaskController) => void,
): Promise<InvokeResult<M>> {
  // Same operation already in flight → reuse it (same process, same task row).
  const inflight = activeByMethod.get(method);
  if (inflight) return inflight as Promise<InvokeResult<M>>;

  const task = beginTask(label);
  const taskId = `git-${Date.now().toString(36)}-${++seq}`;
  const queued = pending > 0;
  pending += 1;
  // A queued task has no child process yet, so the ✕ must be honored locally
  // on top of the (still useful) abort call for the case where it already runs.
  let cancelRequested = false;
  const requestCancel = () => {
    cancelRequested = true;
    void window.nerve.invoke("git:cancelTask", { taskId }).catch(() => {});
  };
  task.onCancel(requestCancel);
  onController?.({ cancel: requestCancel, isCancelled: () => task.cancelled });

  const run = enqueue(async (): Promise<InvokeResult<M>> => {
    if (cancelRequested || task.cancelled) {
      task.finish("cancelled");
      throw new TaskCancelledError(cancelledText);
    }
    task.setDetail(undefined);
    try {
      const res = await window.nerve.invoke(method, { ...(params as object), taskId } as InvokeParams<M>);
      const cancelledResult = (res as { cancelled?: boolean }).cancelled === true;
      if (task.cancelled || cancelledResult) {
        task.finish("cancelled");
        throw new TaskCancelledError(cancelledText);
      }
      const ok = (res as { ok?: boolean }).ok;
      if (ok === false) {
        task.finish("failed", (res as { error?: string }).error);
      } else {
        task.finish("done");
      }
      return res;
    } catch (err) {
      if (err instanceof TaskCancelledError) throw err;
      if (task.cancelled) {
        task.finish("cancelled");
        throw new TaskCancelledError(cancelledText);
      }
      task.finish("failed", err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      pending -= 1;
      activeByMethod.delete(method);
    }
  });

  activeByMethod.set(method, run);
  // Someone else holds git → say "排队中" instead of showing a progress bar that
  // does not move (which reads as a hang).
  if (queued) task.setDetail(translate(getLocale(), "task.queued"));
  return run;
}
