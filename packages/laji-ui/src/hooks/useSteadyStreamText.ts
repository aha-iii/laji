import { useEffect, useRef, useState } from "react";

/**
 * Streaming deltas arrive far faster than a markdown re-parse is worth: each one re-parses the
 * whole accumulated answer and swaps its DOM. Hold the text still and publish it at most once
 * per interval while the stream runs; the closing call (`streaming` false) shows the final text
 * immediately, so nothing is left behind.
 */
export const STREAM_TEXT_INTERVAL_MS = 80;

export function useSteadyStreamText(text: string, streaming: boolean): string {
  const [steady, setSteady] = useState(text);
  const publishedAt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    if (!streaming) {
      publishedAt.current = 0;
      setSteady(text);
      return;
    }
    const now = typeof performance === "object" ? performance.now() : Date.now();
    const wait = STREAM_TEXT_INTERVAL_MS - (now - publishedAt.current);
    if (wait <= 0) {
      publishedAt.current = now;
      setSteady(text);
      return;
    }
    timer.current = setTimeout(() => {
      timer.current = null;
      publishedAt.current = typeof performance === "object" ? performance.now() : Date.now();
      setSteady(text);
    }, wait);
    return () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, [text, streaming]);

  return streaming ? steady : text;
}
