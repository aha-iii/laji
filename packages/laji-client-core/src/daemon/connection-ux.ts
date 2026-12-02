// Shared connection UX thresholds for Agent, VS Code, and desktop hosts.
// Keeps brief recoveries invisible while surfacing sustained outages.

import type { ConnectionState } from "../shared/model";

/** Brief reconnects stay header-only (no ConnectionBar). */
export const CONNECTION_BAR_GRACE_MS = 15_000;

/** Background recover retry after an exhausted attempt sequence (first delay). */
export const RECOVER_RETRY_MS = 5_000;

/** Cap for exponential backoff after repeated recover failures. */
export const RECOVER_RETRY_MAX_MS = 120_000;

/** Last-resort watchdog tick; actual recover may wait longer via backoff. */
export const ENGINE_WATCHDOG_MS = 30_000;

/**
 * Delay before the next recover attempt after `failStreak` consecutive failures.
 * failStreak 0 → 5s, 1 → 10s, … capped at {@link RECOVER_RETRY_MAX_MS}.
 */
export function recoverRetryDelayMs(failStreak: number): number {
  const n = Math.max(0, Math.min(Math.floor(failStreak), 6));
  return Math.min(RECOVER_RETRY_MAX_MS, RECOVER_RETRY_MS * 2 ** n);
}

export function isRecoveringStatus(status: ConnectionState["status"]): boolean {
  return status === "connecting" || status === "starting";
}

/** ConnectionBar is for sustained outages only, not in-flight recovery. */
export function shouldShowConnectionBar(connection: ConnectionState | null, nowMs = Date.now()): boolean {
  if (!connection || connection.status !== "disconnected") return false;
  const since = connection.disconnectedSinceMs;
  if (since === null || since === undefined) return true;
  return nowMs - since >= CONNECTION_BAR_GRACE_MS;
}
