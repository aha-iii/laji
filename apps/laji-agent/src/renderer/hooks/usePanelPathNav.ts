import { useCallback, useEffect, useRef, useState } from "react";

import type { PanelBreadcrumbKind, PanelBreadcrumbTarget } from "../components/PanelPathBreadcrumb";

export interface PanelPathNavEntry {
  rel: string;
  kind: PanelBreadcrumbKind;
}

interface Options {
  /** Current location (controlled). */
  entry: PanelPathNavEntry;
  onApply(entry: PanelPathNavEntry): void;
}

/** Back / forward stack for panel breadcrumb (VS Code–style). */
export function usePanelPathNav({ entry, onApply }: Options) {
  const stackRef = useRef<PanelPathNavEntry[]>([]);
  const indexRef = useRef(-1);
  const applyingRef = useRef(false);
  const [, tick] = useState(0);

  const syncStack = useCallback(
    (next: PanelPathNavEntry) => {
      if (applyingRef.current) return;
      const stack = stackRef.current;
      const idx = indexRef.current;
      const cur = idx >= 0 ? stack[idx] : null;
      if (cur && cur.rel === next.rel && cur.kind === next.kind) return;

      const trimmed = stack.slice(0, idx + 1);
      trimmed.push(next);
      stackRef.current = trimmed;
      indexRef.current = trimmed.length - 1;
      tick((n) => n + 1);
    },
    [],
  );

  useEffect(() => {
    syncStack(entry);
  }, [entry.rel, entry.kind, syncStack]);

  const canBack = indexRef.current > 0;
  const canForward = indexRef.current >= 0 && indexRef.current < stackRef.current.length - 1;

  const applyAt = useCallback(
    (index: number) => {
      const target = stackRef.current[index];
      if (!target) return;
      applyingRef.current = true;
      indexRef.current = index;
      onApply(target);
      tick((n) => n + 1);
      queueMicrotask(() => {
        applyingRef.current = false;
      });
    },
    [onApply],
  );

  const back = useCallback(() => {
    if (indexRef.current <= 0) return;
    applyAt(indexRef.current - 1);
  }, [applyAt]);

  const forward = useCallback(() => {
    if (indexRef.current >= stackRef.current.length - 1) return;
    applyAt(indexRef.current + 1);
  }, [applyAt]);

  const navigate = useCallback(
    (target: PanelBreadcrumbTarget) => {
      onApply(target);
    },
    [onApply],
  );

  return { canBack, canForward, back, forward, navigate };
}
