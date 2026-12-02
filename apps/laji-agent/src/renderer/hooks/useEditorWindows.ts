// Track which workspace paths have a live Editor window (embedded or external workbench).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { sameWorkspace } from "../../shared/run-list";
import { invoke, onDesktopEvent } from "../bridge";

function normalizeKey(path: string): string {
  return path.replace(/\\/g, "/").toLowerCase();
}

/** Order-insensitive, normalized comparison so a value-equal list keeps its previous reference. */
function samePathList(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  const seen = new Set(a.map(normalizeKey));
  return b.every((p) => seen.has(normalizeKey(p)));
}

export interface OpenEditorOptions {
  /** When true, always spawn/focus via `editor:open` (new window). Default: auto. */
  forceNew?: boolean;
  /** Sidebar task session to hand off to Laji Code (`desktop session sync`). */
  sessionRootRunId?: string;
}

export function useEditorWindows(onError: (message: string) => void) {
  const [openPaths, setOpenPaths] = useState<string[]>([]);
  const [loadingKeys, setLoadingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const openKeySet = useMemo(() => new Set(openPaths.map(normalizeKey)), [openPaths]);
  const inFlight = useRef(new Set<string>());

  // The caller may pass an inline lambda (fresh identity every render). Keep the latest
  // callback in a ref so `refresh`/`openEditor` stay identity-stable and the mount effect
  // below cannot re-run every render — that loop was `effect → invoke("editor:list") →
  // setOpenPaths(new array) → render → effect…`.
  const onErrorRef = useRef(onError);
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  // Defense in depth: a value-equal payload must not schedule a re-render, otherwise React
  // still reconciles the whole conversation subtree and wipes the user's text selection.
  const applyWorkspaces = useCallback((workspaces: string[]) => {
    setOpenPaths((prev) => (samePathList(prev, workspaces) ? prev : workspaces));
  }, []);

  const refresh = useCallback(async () => {
    try {
      const { workspaces } = await invoke("editor:list", {});
      applyWorkspaces(workspaces);
    } catch (e) {
      onErrorRef.current(e instanceof Error ? e.message : String(e));
    }
  }, [applyWorkspaces]);

  useEffect(() => {
    void refresh();
    return onDesktopEvent((ev) => {
      if (ev.type === "editor:windows") applyWorkspaces(ev.workspaces);
    });
  }, [refresh, applyWorkspaces]);

  const isOpen = useCallback(
    (path: string) => openPaths.some((p) => sameWorkspace(p, path)),
    [openPaths],
  );

  const isLoading = useCallback((path: string) => loadingKeys.has(normalizeKey(path)), [loadingKeys]);

  const visualState = useCallback(
    (path: string): "idle" | "loading" | "open" => {
      if (isLoading(path)) return "loading";
      if (isOpen(path)) return "open";
      return "idle";
    },
    [isLoading, isOpen],
  );

  const openEditor = useCallback(
    async (path: string, opts?: OpenEditorOptions) => {
      const key = normalizeKey(path);
      if (inFlight.current.has(key)) return;
      inFlight.current.add(key);
      setLoadingKeys((prev) => new Set(prev).add(key));
      try {
        const alreadyOpen = openKeySet.has(key);
        // When Agent still tracks this workspace as open, focus/reuse the existing Code window.
        // forceNew is only for an explicit "new window" action (stale open state after the user
        // closed Code is handled by editor:focus falling back inside the main process).
        if (alreadyOpen && opts?.forceNew !== true) {
          await invoke("editor:focus", {
            workspace: path,
            sessionRootRunId: opts?.sessionRootRunId,
          });
        } else {
          await invoke("editor:open", {
            workspace: path,
            forceNew: opts?.forceNew === true,
            sessionRootRunId: opts?.sessionRootRunId,
          });
        }
        await refresh();
      } catch (e) {
        onErrorRef.current(e instanceof Error ? e.message : String(e));
      } finally {
        inFlight.current.delete(key);
        setLoadingKeys((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [openKeySet, refresh],
  );

  return { openPaths, isOpen, isLoading, visualState, openEditor, refresh };
}
