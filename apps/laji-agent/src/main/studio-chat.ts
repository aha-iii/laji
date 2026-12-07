// 工作台生字：一次 `/chat/completions` 往返，整段返回，不做流式。
//
// 跟出图出片同一个 key 池：`params.apiKey` 由 index.ts 先查这条模型自己的 secret 槽，
// 查不到再落全局 OpenRouter key。所以内置云端项不用单独填钥匙。
//
// 这里只管发请求和把错误翻成人话：模型挑哪个、密钥取哪条都在调用方。

export interface StudioChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface StudioChatParams {
  /** provider 侧的模型名（OpenRouter slug，或自建网关的 model id）。 */
  model: string;
  /** 空 = OpenRouter；自建网关填完整 base，带不带 `/v1` 都认。 */
  baseUrl?: string;
  apiKey: string;
  messages: StudioChatMessage[];
  signal?: AbortSignal;
}

export interface StudioChatResult {
  ok: boolean;
  text?: string;
  error?: string;
  elapsedMs: number;
}

const DEFAULT_BASE = "https://openrouter.ai";
/** 写剧本一次要出几百上千字，本地小模型也慢，给足两分钟。 */
const TIMEOUT_MS = 120_000;

/** 端点：base 自带 `/v1` 就直连，否则补上（OpenRouter 的标准路径是 `/api/v1`）。 */
function chatUrl(baseUrl: string | undefined): string {
  const base = (baseUrl ?? "").trim() === "" ? DEFAULT_BASE : (baseUrl ?? "").trim();
  const trimmed = base.replace(/\/+$/, "");
  if (/\/v\d+$/.test(trimmed)) return `${trimmed}/chat/completions`;
  if (trimmed.includes("openrouter.ai")) return `${trimmed}/api/v1/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

interface ChatBody {
  choices?: { message?: { content?: unknown } }[];
  error?: { message?: unknown } | string;
}

function errorText(body: ChatBody, status: number): string {
  const e = body.error;
  const named = typeof e === "string" ? e : typeof e?.message === "string" ? e.message : "";
  return named === "" ? `请求被拒（HTTP ${status}）` : `请求被拒（HTTP ${status}）：${named}`;
}

export async function studioChat(params: StudioChatParams): Promise<StudioChatResult> {
  const started = Date.now();
  const model = params.model.trim();
  if (model === "") return { ok: false, error: "没有指定文本模型", elapsedMs: 0 };
  const key = params.apiKey.trim();
  if (key === "") {
    return {
      ok: false,
      error: "这条文本模型没有 key：设置 → 模型里给它填一个，或填全局 OpenRouter key",
      elapsedMs: 0,
    };
  }
  const messages = params.messages.filter((m) => m.content.trim() !== "");
  if (messages.length === 0) return { ok: false, error: "没有要发的内容", elapsedMs: 0 };

  const gate = new AbortController();
  const timer = setTimeout(() => gate.abort(), TIMEOUT_MS);
  const onAbort = () => gate.abort();
  params.signal?.addEventListener("abort", onAbort);
  try {
    const res = await fetch(chatUrl(params.baseUrl), {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, max_tokens: 4096 }),
      signal: gate.signal,
    }).catch((e: unknown) => e as Error);

    if (res instanceof Error) {
      const reason = res.name === "AbortError" ? "超时或已取消" : res.message;
      return { ok: false, error: `发送失败：${reason}`, elapsedMs: Date.now() - started };
    }
    const raw = await res.text().catch(() => "");
    let body: ChatBody = {};
    try {
      body = JSON.parse(raw) as ChatBody;
    } catch {
      /* 非 JSON（网关直接回了 HTML）时用原文报错，别吞掉。 */
    }
    if (!res.ok) {
      return { ok: false, error: errorText(body, res.status), elapsedMs: Date.now() - started };
    }
    const content = body.choices?.[0]?.message?.content;
    const text = typeof content === "string" ? content.trim() : "";
    if (text === "") {
      return {
        ok: false,
        error: raw === "" ? "模型没有返回内容" : `模型没有返回内容：${raw.slice(0, 300)}`,
        elapsedMs: Date.now() - started,
      };
    }
    return { ok: true, text, elapsedMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onAbort);
  }
}
