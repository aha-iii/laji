// 把模型密钥推进 daemon **内存**（daemon 是 key 的唯一持有者）。
//
// 为什么不再只靠环境变量：daemon spawn 的每个工具子进程都会继承 env
// （crates 里没有 `env_remove`），一次 `env` 就能读到明文；而且 env 在进程启动时
// 固定，换 key 必须重启 daemon。`SetModelKey` 改完下一个请求就生效。
//
// env 注入仍然保留（旧 daemon 没有该 RPC，且用户可能只配了 `api_key_env`），
// 这里只做“能推就推”的增量：推不动就记日志，不影响本地保存。

import { describeError } from "@laji/client-core/daemon/errors";
import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { DesktopDaemon } from "./daemon";
import type { SecretStore } from "./secrets";

/**
 * 推一把 key：`modelId` 为空串 = 全局 key（`LAJI_API_KEY` 的回退位置）。
 *
 * 值总是从凭据库现读，调用方不需要（也不应该）把明文再传一遍。
 */
export async function pushDaemonModelKey(
  daemon: DesktopDaemon,
  secrets: SecretStore,
  log: Logger,
  modelId: string,
): Promise<boolean> {
  const key = modelId === "" ? secrets.apiKey() : secrets.modelApiKey(modelId);
  try {
    const client = await daemon.ensureClient();
    await client.setModelKey(modelId, key ?? "");
    log.info(
      modelId === ""
        ? `daemon key updated: global=${key !== null}`
        : `daemon key updated: model=${modelId} present=${key !== null}`,
    );
    return true;
  } catch (e) {
    log.warn(`daemon key push failed (${modelId || "global"}): ${describeError(e)}`);
    return false;
  }
}
