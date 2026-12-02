// Cursor Composer 作纯推理后端：Laji daemon 走 OpenAI Chat Completions + tools，
// cursor-inference-proxy 把请求转给 Cursor SDK（client tool loop：tool 由 Laji 执行）。
//
// 构建时可注入远程 proxy（供内网共享 Cursor 额度）：
//   NERVE_CURSOR_INFERENCE_HOST=192.168.x.x
//   NERVE_CURSOR_INFERENCE_AUTH_KEY=<与 proxy 侧 AUTH_KEY 一致>

/** 与 cursor-openai-api / Cursor-Plan2API 常用默认端口一致。 */
export const CURSOR_INFERENCE_PORT = 8787;

/** 默认 127.0.0.1；打包时由 NERVE_CURSOR_INFERENCE_HOST 覆盖。 */
export const CURSOR_INFERENCE_HOST = __NERVE_CURSOR_INFERENCE_HOST__;

export const CURSOR_INFERENCE_BASE_URL = `http://${CURSOR_INFERENCE_HOST}:${CURSOR_INFERENCE_PORT}/v1`;

export const CURSOR_INFERENCE_DEFAULT_MODEL = "composer-2.5";

/** 远程 proxy 构建注入的 Bearer；空 = 本地占位 laji-local。 */
const REMOTE_AUTH_KEY = __NERVE_CURSOR_INFERENCE_AUTH_KEY__.trim();

/** daemon 访问 proxy 时使用的 Bearer（proxy 未设 AUTH_KEY 时可任意非空占位）。 */
export const CURSOR_INFERENCE_DAEMON_API_KEY =
  REMOTE_AUTH_KEY !== "" ? REMOTE_AUTH_KEY : "laji-local";

/** 是否在本机拉起 cursor-inference-proxy（回环地址才拉起）。 */
export function isLocalCursorInferenceHost(host: string = CURSOR_INFERENCE_HOST): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

/** 当前桌面模型设置是否指向 Cursor 推理代理（含远程构建注入的 base_url）。 */
export function isCursorInferenceSettings(settings: { provider: string; baseUrl: string }): boolean {
  if (settings.provider.trim() !== "openai_compatible") return false;
  const url = settings.baseUrl.trim().replace(/\/+$/, "").toLowerCase();
  const expected = CURSOR_INFERENCE_BASE_URL.replace(/\/+$/, "").toLowerCase();
  if (url === expected) return true;
  // 兼容手改 config 但仍是 8787 composer proxy 的情况
  return url.endsWith(":8787/v1") || url.endsWith(":8787");
}
