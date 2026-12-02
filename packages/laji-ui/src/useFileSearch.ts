import { useCallback, useEffect, useRef } from "react";

import { post, onHostMessage } from "./host-bridge";

const SEARCH_TIMEOUT_MS = 8_000;

/** Debounced workspace file search via the extension host (`searchFiles` RPC). */
export function useFileSearch() {
  const seq = useRef(0);
  const pending = useRef(new Map<number, { resolve: (paths: string[]) => void; reject: (e: Error) => void }>());

  useEffect(() => {
    return onHostMessage((msg) => {
      if (msg.type !== "fileSearchResults") return;
      const slot = pending.current.get(msg.requestId);
      if (!slot) return;
      pending.current.delete(msg.requestId);
      if (msg.error) slot.reject(new Error(msg.error));
      else slot.resolve(msg.paths);
    });
  }, []);

  return useCallback((query: string, limit: number) => {
    const requestId = ++seq.current;
    return new Promise<string[]>((resolve, reject) => {
      pending.current.set(requestId, { resolve, reject });
      post({ type: "searchFiles", requestId, query, limit });
      window.setTimeout(() => {
        if (!pending.current.has(requestId)) return;
        pending.current.delete(requestId);
        reject(new Error("file search timed out"));
      }, SEARCH_TIMEOUT_MS);
    });
  }, []);
}
