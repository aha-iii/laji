// Background engine recovery: scheduled retry after failures plus a slow safety net.
// Failed recovers back off exponentially so a wedged/missing lajid does not spawn-spam.

import type { DaemonManager } from "./lifecycle";
import type { Logger } from "./lifecycle";
import { describeError } from "./errors";
import { ENGINE_WATCHDOG_MS, recoverRetryDelayMs } from "./connection-ux";

export interface EngineWatchdogOptions {
  /** When false, no timers are installed. */
  enabled: boolean;
  log: Logger;
  /** Defaults to `daemon.recoverConnection`. */
  recover?(): Promise<boolean>;
  /** Injectable clock for tests. */
  nowMs?: () => number;
}

export interface EngineWatchdog {
  dispose(): void;
}

/**
 * Installs recover scheduling on daemon state changes and a slow watchdog interval.
 * Callers should pass `enabled: app.isPackaged && autoStartDaemon` (and respect
 * `LAJI_SKIP_DAEMON_AUTOSTART` in the extension).
 */
export function installEngineWatchdog(daemon: DaemonManager, opts: EngineWatchdogOptions): EngineWatchdog {
  if (!opts.enabled) {
    return { dispose: () => {} };
  }

  const recover = opts.recover ?? (() => daemon.recoverConnection());
  const nowMs = opts.nowMs ?? (() => Date.now());
  let recoverTimer: ReturnType<typeof setTimeout> | null = null;
  let recoverBusy = false;
  let failStreak = 0;
  let lastAttemptMs = 0;

  const clearRecoverTimer = () => {
    if (recoverTimer) {
      clearTimeout(recoverTimer);
      recoverTimer = null;
    }
  };

  const runRecover = (reason: string) => {
    if (recoverBusy || daemon.connection.status === "connected") return;
    const gap = recoverRetryDelayMs(failStreak);
    const elapsed = nowMs() - lastAttemptMs;
    if (lastAttemptMs > 0 && elapsed < gap) {
      if (reason === "watchdog") return;
      // scheduled retry: wait the remainder
      clearRecoverTimer();
      recoverTimer = setTimeout(() => {
        recoverTimer = null;
        runRecover("scheduled retry");
      }, gap - elapsed);
      return;
    }

    recoverBusy = true;
    lastAttemptMs = nowMs();
    void recover()
      .then((ok) => {
        if (ok) {
          failStreak = 0;
          opts.log.info(`engine connection restored (${reason})`);
        } else {
          failStreak += 1;
          opts.log.warn(
            `engine recover did not connect (${reason}); next delay ${recoverRetryDelayMs(failStreak)}ms`,
          );
        }
      })
      .catch((e) => {
        failStreak += 1;
        opts.log.warn(
          `engine recover failed (${reason}): ${describeError(e)}; next delay ${recoverRetryDelayMs(failStreak)}ms`,
        );
      })
      .finally(() => {
        recoverBusy = false;
        if (daemon.connection.status === "disconnected") {
          scheduleRecover();
        }
      });
  };

  const scheduleRecover = () => {
    if (recoverTimer || daemon.connection.status === "connected") return;
    const delay = recoverRetryDelayMs(failStreak);
    recoverTimer = setTimeout(() => {
      recoverTimer = null;
      runRecover("scheduled retry");
    }, delay);
  };

  const onChange = (state: { status: string }) => {
    if (state.status === "connected") {
      failStreak = 0;
      clearRecoverTimer();
      return;
    }
    if (state.status === "disconnected") {
      scheduleRecover();
    }
  };

  daemon.on("change", onChange);

  const watchdog = setInterval(() => {
    if (recoverBusy || daemon.connection.status !== "disconnected") return;
    runRecover("watchdog");
  }, ENGINE_WATCHDOG_MS);

  return {
    dispose: () => {
      clearRecoverTimer();
      clearInterval(watchdog);
      daemon.off("change", onChange);
    },
  };
}
