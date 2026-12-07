/**
 * 本机 ComfyUI 的 IndexTTS2 配音：一句话合成一次。
 *
 * 为什么不继续用视频模型自带的那条音轨：H3 的音频是音画同出的副产物，
 * 32kHz、没有任何演技控制，而且必须和画面等长——台词一长就只能压成快语速，
 * 成片就是「又快又糊」。配音单独合成，才能给每个角色固定音色、按句控制情绪，
 * 再在拼成片时混成一条独立对白轨（音色和镜头长度彻底解耦）。
 *
 * 节点来自 `ComfyUI_IndexTTS`（billwuhao），用的那条最小链：
 *   LoadAudio（参考音色）→ PrimitiveString（台词）→ IndexTTS2Run → SaveAudio
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { comfyBase } from "./studio-generate-comfy";

/** 一句台词在 MPS 上第一次要加载模型，给足余量；之后每句只是采样。 */
const TTS_TIMEOUT_MS = 15 * 60 * 1000;
const POLL_MS = 1500;

/** 中文台词里出现这些字，多半该带情绪——先给个保守的默认，用户还能改。 */
const EMO_VECTOR_ORDER = ["Happy", "Angery", "Sad", "Fear", "Hate", "Low", "Surprise", "Neutral"] as const;

type ComfyFile = { filename?: string; subfolder?: string; type?: string };
type HistoryEntry = {
  status?: { status_str?: string; completed?: boolean; messages?: unknown[] };
  outputs?: Record<string, Record<string, unknown>>;
};

export type TtsArgs = {
  text: string;
  /** ComfyUI input 目录里的参考音色文件名（由 `uploadVoice` 上传得到）。 */
  voiceName: string;
  /** 情绪描述，交给模型的 `emo_text`（`use_emo_text` 打开时才生效）。 */
  emoText?: string;
  /** 八维情绪向量，按 `EMO_VECTOR_ORDER` 顺序；给了就不走文本情绪。 */
  emoVector?: readonly number[];
  /** 出音前缀，落盘成 `<prefix>_00001_.flac`。 */
  prefix: string;
  /** 批量合成时保持模型常驻：默认的 true 每句都要重载几 GB 权重。 */
  unloadModel?: boolean;
  signal?: AbortSignal;
};

export type TtsResult = { ok: true; bytes: Buffer } | { ok: false; error: string };

function emoVectorText(v: readonly number[]): string {
  const nums = EMO_VECTOR_ORDER.map((_, i) => (typeof v[i] === "number" && Number.isFinite(v[i]) ? v[i] : 0));
  return `[${nums.join(", ")}]`;
}

/** 把参考音色传到 ComfyUI 的 input 目录；`/upload/image` 是通用上传口，音频同样走它。 */
export async function uploadVoice(
  env: NodeJS.ProcessEnv,
  file: { bytes: Buffer; name: string; mime: string },
  signal?: AbortSignal,
): Promise<string | null> {
  const base = comfyBase(env);
  const form = new FormData();
  form.append("image", new Blob([new Uint8Array(file.bytes)], { type: file.mime }), file.name);
  form.append("overwrite", "true");
  const res = await fetch(`${base}/upload/image`, {
    method: "POST",
    body: form,
    ...(signal ? { signal } : {}),
  }).catch(() => null);
  if (res === null || !res.ok) return null;
  const body = (await res.json().catch(() => ({}))) as { name?: string };
  return typeof body.name === "string" && body.name !== "" ? body.name : null;
}

function buildTtsGraph(args: TtsArgs): Record<string, { class_type: string; inputs: Record<string, unknown> }> {
  const emoText = (args.emoText ?? "").trim();
  const useVector = args.emoVector !== undefined && args.emoVector.length > 0;
  return {
    "1": { class_type: "LoadAudio", inputs: { audio: args.voiceName } },
    "2": { class_type: "PrimitiveString", inputs: { value: args.text } },
    "3": {
      class_type: "IndexTTS2Run",
      inputs: {
        audio: ["1", 0],
        text: ["2", 0],
        top_k: 30,
        top_p: 0.8,
        temperature: 0.8,
        num_beams: 3,
        max_mel_tokens: 1500,
        max_text_tokens_per_sentence: 120,
        custom_cuda_kernel: false,
        deepspeed: false,
        unload_model: args.unloadModel === true,
        ...(useVector
          ? { emo_vector: emoVectorText(args.emoVector!), use_emo_text: false }
          : emoText === ""
            ? {}
            : { use_emo_text: true, emo_text: emoText, emo_vector: "" }),
      },
    },
    "4": { class_type: "SaveAudio", inputs: { audio: ["3", 0], filename_prefix: args.prefix } },
  };
}

/** 从一个 history 条目里找 `SaveAudio` 落下来的音频文件。 */
function pickAudio(entry: HistoryEntry): ComfyFile | null {
  for (const node of Object.values(entry.outputs ?? {})) {
    for (const value of Object.values(node ?? {})) {
      if (!Array.isArray(value)) continue;
      for (const item of value) {
        const file = item as ComfyFile | null;
        if (file && typeof file.filename === "string" && /\.(flac|wav|mp3|opus)$/i.test(file.filename)) return file;
      }
    }
  }
  return null;
}

function errorOf(entry: HistoryEntry): string {
  for (const m of entry.status?.messages ?? []) {
    if (!Array.isArray(m)) continue;
    if (m[0] === "execution_error") {
      const body = (m[1] ?? {}) as { exception_message?: string; node_type?: string };
      const msg = String(body.exception_message ?? "").trim();
      if (msg !== "") return `${body.node_type ?? "节点"} 报错：${msg}`;
    }
    if (m[0] === "execution_interrupted") return "ComfyUI 侧被中断";
  }
  return "";
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  const res = await fetch(url, { ...(signal ? { signal } : {}) }).catch(() => null);
  if (res === null || !res.ok) return null;
  return (await res.json().catch(() => null)) as T | null;
}

/** 合成一句，直接拿到音频字节。 */
export async function generateComfyTts(args: TtsArgs, env: NodeJS.ProcessEnv): Promise<TtsResult> {
  const text = args.text.trim();
  if (text === "") return { ok: false, error: "没有台词" };
  if (args.voiceName === "") return { ok: false, error: "没有参考音色：先给这个角色一段 3 秒以上的录音" };
  const base = comfyBase(env);
  const submit = await fetch(`${base}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: buildTtsGraph(args), client_id: `laji-tts-${Date.now()}` }),
    ...(args.signal ? { signal: args.signal } : {}),
  }).catch((e: unknown) => e as Error);
  if (submit instanceof Error) return { ok: false, error: `配音提交失败：${submit.message}` };
  const body = (await submit.json().catch(() => ({}))) as { prompt_id?: string; node_errors?: Record<string, unknown> };
  const promptId = body.prompt_id;
  if (!submit.ok || typeof promptId !== "string" || promptId === "") {
    const detail =
      body.node_errors && Object.keys(body.node_errors).length > 0
        ? JSON.stringify(body.node_errors)
        : `HTTP ${submit.status}`;
    return { ok: false, error: `配音图被拒：${detail}（多半是 IndexTTS2 节点或模型没装好）` };
  }

  const started = Date.now();
  let file: ComfyFile | null = null;
  while (Date.now() - started < TTS_TIMEOUT_MS) {
    if (args.signal?.aborted) return { ok: false, error: "已取消" };
    const hist = await getJson<Record<string, HistoryEntry>>(`${base}/history/${promptId}`, args.signal);
    const entry = hist?.[promptId];
    if (entry) {
      if (entry.status?.status_str === "error") return { ok: false, error: errorOf(entry) || "配音执行失败" };
      if (entry.status?.completed === true) {
        file = pickAudio(entry);
        if (file === null) return { ok: false, error: "配音跑完了但没有音频文件" };
        break;
      }
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  if (file === null) return { ok: false, error: `配音等了 ${Math.round(TTS_TIMEOUT_MS / 60000)} 分钟没出来` };

  const query = new URLSearchParams({
    filename: file.filename ?? "",
    subfolder: file.subfolder ?? "",
    type: file.type ?? "output",
  });
  const download = await fetch(`${base}/view?${query.toString()}`).catch((e: unknown) => e as Error);
  if (download instanceof Error) return { ok: false, error: `取配音成品失败：${download.message}` };
  if (!download.ok) return { ok: false, error: `取配音成品失败：HTTP ${download.status}` };
  return { ok: true, bytes: Buffer.from(await download.arrayBuffer()) };
}

/** 工作区相对路径归一：任何一段是 `..` 就当作逃逸。 */
function safeRel(rel: string): string | null {
  const norm = rel.replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (norm === "") return null;
  if (norm.split("/").some((seg) => seg === "..")) return null;
  return norm;
}

const MIME: Record<string, string> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
};

/**
 * 合成一句台词并落进工作区：参考音色从本地读、上传一次，成品写到 `配音/<name>.flac`。
 * 返回的相对路径直接进 `concatShots` 的 `dubs`，和视频镜头一一对齐。
 */
export async function ttsToWorkspace(
  workspace: string,
  args: {
    text: string;
    /** 角色卡上的声线（工作区相对）。 */
    voiceRel: string;
    /** 落盘名，不加扩展名。 */
    name: string;
    emoText?: string;
    unloadModel?: boolean;
    signal?: AbortSignal;
  },
  env: NodeJS.ProcessEnv,
): Promise<{ ok: true; relPath: string } | { ok: false; error: string }> {
  if (args.text.trim() === "") return { ok: false, error: "这一镜没有台词" };
  const voice = safeRel(args.voiceRel);
  if (voice === null) return { ok: false, error: "这个角色还没有可用的声线录音" };
  let bytes: Buffer;
  try {
    bytes = await readFile(path.join(workspace, voice));
  } catch {
    return { ok: false, error: `声线录音读不到：${voice}` };
  }
  const ext = path.extname(voice).replace(".", "").toLowerCase();
  const uploaded = await uploadVoice(
    env,
    { bytes, name: path.basename(voice), mime: MIME[ext] ?? "audio/wav" },
    args.signal,
  );
  if (uploaded === null) return { ok: false, error: "声线传不到 ComfyUI（服务没起或端口不对）" };

  const made = await generateComfyTts(
    {
      text: args.text,
      voiceName: uploaded,
      prefix: "laji-dub",
      ...(args.unloadModel === true ? { unloadModel: true } : {}),
      ...(args.emoText !== undefined && args.emoText.trim() !== "" ? { emoText: args.emoText } : {}),
      ...(args.signal === undefined ? {} : { signal: args.signal }),
    },
    env,
  );
  if (!made.ok) return made;

  const rel = safeRel(`配音/${args.name}.flac`);
  if (rel === null) return { ok: false, error: "配音文件名不合法" };
  const out = path.join(workspace, rel);
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, made.bytes);
  return { ok: true, relPath: rel };
}
