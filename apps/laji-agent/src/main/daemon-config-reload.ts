// Hot-reload daemon config (model profiles + MCP) without full process restart.

import { GrpcCode, describeError, isGrpcError } from "@laji/client-core/daemon/errors";
import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { DesktopDaemon } from "./daemon";

/** Apply config.toml changes to a running engine; fall back to restart on old daemons or path changes. */
export async function applyDaemonConfigReload(daemon: DesktopDaemon, log: Logger, reason: string): Promise<void> {
  // 几个插件同时装完就会同时要求 reload（每个都改了自己的 MCP / config 条目），
  // 而 engine 那边不是并发安全的：两次 reload 交错会把刚下发的一条盖回去。
  // 这里排成一条链，后到的等前一个落地；单个失败不影响后面的（仍会抛给调用者）。
  const previous = reloadChain;
  const run = previous.catch(() => {}).then(() => reloadNow(daemon, log, reason));
  reloadChain = run.catch(() => {});
  return run;
}

let reloadChain: Promise<void> = Promise.resolve();

async function reloadNow(daemon: DesktopDaemon, log: Logger, reason: string): Promise<void> {
  try {
    const client = await daemon.ensureClient();
    const res = await client.reloadLocalConfig();
    log.info(
      `daemon config reloaded (${reason}): profilesUpdated=${res.model_profiles_updated} mcp +${res.mcp_added.length} -${res.mcp_removed.length} ~${res.mcp_reloaded.length}`,
    );
  } catch (e) {
    if (isGrpcError(e) && e.code === GrpcCode.UNIMPLEMENTED) {
      await daemon.restart();
      log.info(`daemon restarted (${reason}, ReloadLocalConfig unavailable)`);
      return;
    }
    throw e;
  }
}

export async function applyDaemonConfigReloadSafe(daemon: DesktopDaemon, log: Logger, reason: string): Promise<void> {
  try {
    await applyDaemonConfigReload(daemon, log, reason);
  } catch (e) {
    log.warn(`daemon config reload failed (${reason}): ${describeError(e)}`);
  }
}
