import type { DaemonClient } from "@laji/client-core/daemon/client";
import {
  filterDismissedTasks,
  mergeRunListEntries,
  missingSessionRootIds,
  sameWorkspace,
  sessionTaskRuns,
  toRunListEntry,
  type RunListEntry,
} from "@laji/client-core/shared/run-list";

const SIDEBAR_ROOT_HYDRATE_MAX = 24;

export async function listSidebarRunsForWorkspace(
  client: DaemonClient,
  limit: number,
  dismissed: ReadonlySet<string>,
  workspaceRoot: string | null,
): Promise<RunListEntry[]> {
  // `by_session`：`limit` 计「每个工作区」的会话数，与侧栏一行一个会话对齐（见 proto ListRunsRequest）。
  const raw = await client.listRuns(limit, false, true);
  let entries = filterDismissedTasks(raw.map(toRunListEntry), dismissed);
  const missing = missingSessionRootIds(entries).slice(0, SIDEBAR_ROOT_HYDRATE_MAX);
  if (missing.length > 0) {
    const fetched = await Promise.all(
      missing.map(async (runId) => {
        try {
          return await client.getRun(runId);
        } catch {
          return null;
        }
      }),
    );
    const extra = fetched.filter((r): r is NonNullable<typeof r> => r !== null).map(toRunListEntry);
    if (extra.length > 0) entries = mergeRunListEntries(entries, extra);
  }
  if (workspaceRoot === null) return sessionTaskRuns(entries);
  return sessionTaskRuns(entries.filter((r) => sameWorkspace(r.workspaceRoot, workspaceRoot)));
}
