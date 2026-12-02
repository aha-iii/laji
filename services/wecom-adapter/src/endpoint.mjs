// 引擎端点发现。规则与 packages/laji-client-core/src/daemon/socket.ts 保持一致：
//
//   runtime dir   = $XDG_RUNTIME_DIR/laji | <data dir>/run
//   data dir      = $LAJI_DATA_DIR | %LOCALAPPDATA%\laji | ~/.local/share/laji
//   端点文件      = <runtime dir>/daemon.endpoint      (JSON)
//
// 这里不引 client-core 包，是为了让适配器能独立用 `node src/main.mjs` 跑起来，
// 不必先 build 整个 workspace。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ENDPOINT_FILE_VERSION = 1;

/** `<data dir>`：与引擎相同的解析顺序。 */
export function resolveDataDir(env = process.env) {
  if (env.LAJI_DATA_DIR) return env.LAJI_DATA_DIR;
  if (process.platform === "win32") {
    const local = env.LOCALAPPDATA || (env.USERPROFILE ? path.join(env.USERPROFILE, "AppData", "Local") : os.tmpdir());
    return path.join(local, "laji");
  }
  return path.join(env.HOME || os.homedir(), ".local", "share", "laji");
}

/** `<runtime>`：端点文件与 unix socket 所在目录。 */
export function resolveRuntimeDir(env = process.env) {
  if (env.XDG_RUNTIME_DIR) return path.join(env.XDG_RUNTIME_DIR, "laji");
  return path.join(resolveDataDir(env), "run");
}

export function defaultEndpointPath(env = process.env) {
  return path.join(resolveRuntimeDir(env), "daemon.endpoint");
}

/**
 * 读端点文件。`LAJI_ENDPOINT_FILE` 可显式覆盖（多引擎 / 测试）。
 * 返回 `{ kind, addr? | path? | name?, token?, pid, version }`。
 */
export function readEndpoint(explicitPath) {
  const file = explicitPath || process.env.LAJI_ENDPOINT_FILE || defaultEndpointPath();
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") {
      throw new Error(`找不到引擎端点文件 ${file}（引擎没启动？先执行 laji daemon start，或打开桌面端）`);
    }
    throw e;
  }
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== "object") throw new Error(`端点文件内容不是对象: ${file}`);
  if (raw.version !== ENDPOINT_FILE_VERSION) {
    throw new Error(`端点文件版本 ${raw.version} 不受支持（期望 ${ENDPOINT_FILE_VERSION}）`);
  }
  if (raw.kind !== "tcp" && raw.kind !== "unix" && raw.kind !== "pipe") {
    throw new Error(`端点文件 kind 未知: ${String(raw.kind)}`);
  }
  if (raw.kind === "tcp" && (!raw.addr || !raw.token)) {
    throw new Error("端点文件声明 tcp 但缺少 addr / token");
  }
  return { file, ...raw };
}
