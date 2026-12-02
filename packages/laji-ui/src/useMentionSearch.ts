import { useEffect, useRef, useState } from "react";

import { useFileSearch } from "./useFileSearch";

const DEBOUNCE_MS = 80;
export const MENTION_PICKER_LIMIT = 24;

/** Debounced workspace file search for the inline `@` mention picker. */
export function useMentionSearch(open: boolean, query: string) {
  const searchFiles = useFileSearch();
  const [paths, setPaths] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setPaths([]);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError(null);
      void searchFiles(query, MENTION_PICKER_LIMIT).then(
        (res) => {
          if (cancelled) return;
          setPaths(res);
          setLoading(false);
        },
        (e: unknown) => {
          if (cancelled) return;
          setError(e instanceof Error ? e.message : String(e));
          setPaths([]);
          setLoading(false);
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, searchFiles]);

  return { paths, loading, error };
}

/** Reset selected row when the result set changes. */
export function useMentionSelection(pathCount: number, query: string, open: boolean) {
  const [index, setIndex] = useState(0);
  const prevQuery = useRef(query);
  useEffect(() => {
    if (!open) {
      setIndex(0);
      return;
    }
    if (prevQuery.current !== query) {
      prevQuery.current = query;
      setIndex(0);
    }
  }, [open, query]);
  useEffect(() => {
    if (index >= pathCount && pathCount > 0) setIndex(pathCount - 1);
  }, [index, pathCount]);
  return [index, setIndex] as const;
}
