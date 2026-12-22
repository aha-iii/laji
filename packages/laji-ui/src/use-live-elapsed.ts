import { useSyncExternalStore } from "react";

// Only mounted duration labels subscribe. Keep the snapshot stable between ticks.
const listeners = new Set<() => void>();
let now = 0;
let timer: ReturnType<typeof setInterval> | undefined;

function tick() {
  now = Date.now();
  listeners.forEach((notify) => notify());
}

function subscribe(notify: () => void) {
  if (listeners.size === 0) {
    now = Date.now();
    timer = setInterval(tick, 1000);
  }
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (listeners.size === 0) {
      clearInterval(timer);
      timer = undefined;
      now = 0;
    }
  };
}

const snapshot = () => now;
const serverSnapshot = () => 0;

export function useLiveElapsed(startedAt: number, initial: number): number {
  const time = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  return Math.max(initial, time - startedAt);
}
