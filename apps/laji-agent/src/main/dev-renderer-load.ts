// Dev renderer load recovery.
//
// Chromium's network service sometimes dies once during the first Vite navigation
// (`Network service crashed or was terminated, restarting service`) and the in-flight
// `loadURL` never settles and never emits `did-fail-load`. The window is created with
// `show: false` until `ready-to-show`, so that hang leaves the process up and the
// window invisible. A stalled attempt is stopped and retried; the last attempt falls
// back to the packaged renderer.

/** Loads already started before giving up. Matches the `loadURL` catch retry cap. */
export const DEV_RENDERER_MAX_ATTEMPTS = 3;

/**
 * How long one dev `loadURL` may stay unfinished before it is treated as stuck.
 * Vite's first dependency optimize can run for about 15s and still complete;
 * a wedged navigation after a network-service restart does not.
 */
export const DEV_RENDERER_STALL_MS = 20_000;

export type StalledDevLoadAction = "retry" | "fallback";

/**
 * @param attempt Zero-based index of the load that just exceeded `DEV_RENDERER_STALL_MS`.
 */
export function stalledDevLoadAction(
  attempt: number,
  maxAttempts: number = DEV_RENDERER_MAX_ATTEMPTS,
): StalledDevLoadAction {
  if (attempt + 1 < maxAttempts) return "retry";
  return "fallback";
}
