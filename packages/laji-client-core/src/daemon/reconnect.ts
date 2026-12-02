// Reconnect schedule used after the gRPC channel to the daemon drops.
//
// Exponential backoff with a cap; the total window (~15 s) covers a daemon
// restart (`laji daemon stop && start`, MCP servers included) without
// keeping a dead run spinning for minutes.

export interface ReconnectPolicy {
  initialDelayMs: number;
  maxDelayMs: number;
  maxAttempts: number;
}

/** Localhost / unix-socket recoveries: shorter first delay for invisible reconnect. */
export const FAST_LOCAL_RECONNECT_POLICY: ReconnectPolicy = {
  initialDelayMs: 150,
  maxDelayMs: 2_000,
  maxAttempts: 6,
};

export const DEFAULT_RECONNECT_POLICY: ReconnectPolicy = FAST_LOCAL_RECONNECT_POLICY;

/** Delay before attempt `attempt` (1-based); null once the policy is exhausted. */
export function reconnectDelayMs(attempt: number, policy: ReconnectPolicy = DEFAULT_RECONNECT_POLICY): number | null {
  if (attempt < 1 || attempt > policy.maxAttempts) return null;
  const raw = policy.initialDelayMs * 2 ** (attempt - 1);
  return Math.min(raw, policy.maxDelayMs);
}

/** Full schedule, useful for logging and tests. */
export function reconnectSchedule(policy: ReconnectPolicy = DEFAULT_RECONNECT_POLICY): number[] {
  const out: number[] = [];
  for (let attempt = 1; ; attempt += 1) {
    const d = reconnectDelayMs(attempt, policy);
    if (d === null) return out;
    out.push(d);
  }
}
