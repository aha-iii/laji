import { useEffect, useState } from "react";

/**
 * `active` gated by a delay — the standard cure for "loading" states that flash for
 * a fraction of a second and make the UI feel like it is cut in two.
 *
 * Why a delay rather than no indicator at all: a git read that lands in 200-400 ms
 * shows nothing (the list simply appears), while the slow tail — first open after
 * launch, a cold file-system cache, a huge repo — still gets feedback instead of a
 * blank panel that looks like a failed click.
 *
 * 250 ms is the threshold: just above the ~100 ms mark where a response still reads
 * as instantaneous, and below the ~1 s where users start doubting the click landed.
 */
export function useDelayedFlag(active: boolean, delayMs = 250): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const timer = window.setTimeout(() => setShown(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [active, delayMs]);
  return active && shown;
}
