// 工作台（三栏短剧壳）自己的模型池：生图 / 视频 / 文本三类共用一份清单。
//
// 与 `studio-models.ts` 不是一回事：那份是给 daemon 的 profile 清单（带 `zuomeng-`
// 前缀、同步进 config.toml），只有对话能力；工作台出图出片走的是主进程直连 provider，
// 需要按「用途」分开记，所以单开这一份。
//
// 文件落在 `userData/Studio/workbench-models.json`，全局一份不按 specId 分：
// 模型是账号级资源，跟哪个工作室无关。
//
// 这里只放纯数据与纯函数；读写文件在 `main/studio/workbench-models-file.ts`。

/** 三类用途。文本是对话/剧本，生图与视频落到工作台的两个生成口。 */
export type WorkbenchKind = "text" | "image" | "video";

export const WORKBENCH_KINDS: readonly WorkbenchKind[] = ["image", "video", "text"];

export const WORKBENCH_KIND_LABELS: Record<WorkbenchKind, string> = {
  image: "生图",
  video: "视频",
  text: "文本",
};

export interface WorkbenchModel {
  /** 稳定 id；也是这条模型自己的 secret 槽名（`secrets.modelApiKey(id)`）。 */
  id: string;
  kind: WorkbenchKind;
  /** 下拉里显示的名字。 */
  label: string;
  /** 真正交给 provider 的模型名：云端是 OpenRouter slug，本机是 MLX 模型 id。 */
  model: string;
  /** 空 = OpenRouter 默认端点。自建网关填完整 base（含 /v1）。 */
  baseUrl: string;
  /** 内置项不可删，`model` 也不改；用户添加的都是 false。 */
  builtin?: boolean;
}

export interface WorkbenchModelsFile {
  models: WorkbenchModel[];
  selected: Record<WorkbenchKind, string>;
  /** 视频优化旋钮。旧文件里没有，读出来会补上默认值。 */
  video?: WorkbenchVideoOptimize;
}

/**
 * 视频优化：本地 ComfyUI 出片链路上的四个旋钮，跟模型池一起存在模型设置里。
 *
 * 默认全 `auto` = 完全保持旧行为，用户想接管哪一项就改哪一项。
 * 下面的依据都是本机实测（2026-12-08，同 seed / 2 秒镜 / 4 步）：
 * 480P 采样 28.2 s/步、720P 96 s/步（3.4 倍）；后处理 864×352 只要 12 s，
 * 而串一次 RealESRGAN 要 220 s，锐度只高 1%（lanczos 0.862 / esrgan 0.872）。
 */
export interface WorkbenchVideoOptimize {
  /** 采样档。auto = 交付 480P 就按 480P 采，否则 720P。 */
  sampleRes: "auto" | "480P" | "720P";
  /** 交付档。auto = 走页面选的那个清晰度。 */
  deliverRes: "auto" | "480P" | "720P" | "1080P";
  /** 补帧倍数：1 = 不补，2 = RIFE 拉到两倍帧率。 */
  fpsMultiplier: 1 | 2;
  /** 放大方式。auto = 需要放大时串 ESRGAN（旧行为）。 */
  upscale: "auto" | "lanczos" | "esrgan";
}

export const DEFAULT_VIDEO_OPTIMIZE: WorkbenchVideoOptimize = {
  sampleRes: "auto",
  deliverRes: "auto",
  fpsMultiplier: 2,
  upscale: "auto",
};

/** 选项与界面文案放这里：主进程只认字段值，不认显示名。 */
export const VIDEO_OPTIMIZE_CHOICES = {
  sampleRes: [
    { value: "auto", label: "自动" },
    { value: "480P", label: "480P（快，28 s/步）" },
    { value: "720P", label: "720P（95 s/步）" },
  ],
  deliverRes: [
    { value: "auto", label: "自动（跟页面选的清晰度）" },
    { value: "480P", label: "480P" },
    { value: "720P", label: "720P" },
    { value: "1080P", label: "1080P" },
  ],
  fpsMultiplier: [
    { value: 1, label: "不补帧" },
    { value: 2, label: "2× 补帧（RIFE）" },
  ],
  upscale: [
    { value: "auto", label: "自动（需放大时串锐化）" },
    { value: "lanczos", label: "lanczos（秒级）" },
    { value: "esrgan", label: "RealESRGAN（220 s/镜）" },
  ],
} as const;

export const WORKBENCH_MODELS_FILE_NAME = "workbench-models.json";

/**
 * 内置项 = 现在工作台写死的那几条。
 *
 * `model` 字段是原来界面上那个 id，主进程的 `studio-generate*` 认的就是它；
 * 改这里等于改线上行为，所以内置项一律不许在界面里编辑。
 *
 * 文本一条都不内置：文本要真打 `/chat/completions`，凭空写一个 slug 过去就是 400。
 * 用户要生字，先自己添加一条（选厂商、填模型 id、填 key）。
 */
const BUILTIN: readonly WorkbenchModel[] = [
  {
    id: "wb-local-qwen-image",
    kind: "image",
    label: "Qwen-Image 2.1",
    model: "本地 · Qwen-Image（MLX）",
    baseUrl: "",
    builtin: true,
  },
  {
    id: "wb-gpt-image-1",
    kind: "image",
    label: "OpenAI GPT-Image 1",
    model: "GPT-Image 1",
    baseUrl: "",
    builtin: true,
  },
  {
    id: "wb-seedream-45",
    kind: "image",
    label: "即梦 Seedream 4.5",
    model: "Seedream 4.5",
    baseUrl: "",
    builtin: true,
  },
  {
    id: "wb-gemini-flash-image",
    kind: "image",
    label: "Gemini 2.5 Flash Image",
    model: "Gemini 2.5 Flash Image",
    baseUrl: "",
    builtin: true,
  },
  {
    id: "wb-local-minimax",
    kind: "video",
    label: "MiniMax H3",
    model: "本地 · MiniMax（MLX）",
    baseUrl: "",
    builtin: true,
  },
];

/** 新条目 id：`wb-<随机串>`，与内置项的 id 不会撞。 */
export function newWorkbenchModelId(): string {
  return `wb-${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 7)}`;
}

export function workbenchModelById(
  file: WorkbenchModelsFile,
  id: string,
): WorkbenchModel | undefined {
  return file.models.find((m) => m.id === id);
}

/** 某一类的全部可选项：内置项在前，用户添加的在后（按添加顺序）。 */
export function modelsOfKind(file: WorkbenchModelsFile, kind: WorkbenchKind): WorkbenchModel[] {
  return file.models.filter((m) => m.kind === kind);
}

/** 该类当前选中的条目；选中项失效时退到第一条，一条都没有则 undefined。 */
export function selectedModelOf(
  file: WorkbenchModelsFile,
  kind: WorkbenchKind,
): WorkbenchModel | undefined {
  const list = modelsOfKind(file, kind);
  const wanted = file.selected[kind] ?? "";
  return list.find((m) => m.id === wanted) ?? list[0];
}

function normalizeKind(raw: unknown): WorkbenchKind | null {
  return raw === "image" || raw === "video" || raw === "text" ? raw : null;
}

function pickOne<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T {
  return typeof raw === "string" && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

/** 白名单收敛：界面改了选项也不会把旧文件里的怪值带进主进程。 */
function normalizeOptimize(raw: unknown): WorkbenchVideoOptimize {
  const src = (raw ?? {}) as Partial<Record<keyof WorkbenchVideoOptimize, unknown>>;
  return {
    sampleRes: pickOne(src.sampleRes, ["auto", "480P", "720P"] as const, DEFAULT_VIDEO_OPTIMIZE.sampleRes),
    deliverRes: pickOne(
      src.deliverRes,
      ["auto", "480P", "720P", "1080P"] as const,
      DEFAULT_VIDEO_OPTIMIZE.deliverRes,
    ),
    fpsMultiplier: src.fpsMultiplier === 1 ? 1 : 2,
    upscale: pickOne(src.upscale, ["auto", "lanczos", "esrgan"] as const, DEFAULT_VIDEO_OPTIMIZE.upscale),
  };
}

/**
 * 收敛成合法形状：内置项永远在最前（用户删不掉），未知 kind / 空模型名一律丢掉，
 * 选中项必须存在，否则退回该类第一条。
 *
 * 内置项以 `BUILTIN` 为准而不是读盘值：老文件里若留下改过的内置项，按内置覆盖，
 * 免得界面显示一套、生成时用另一套。
 */
export function normalizeWorkbenchModels(raw: unknown): WorkbenchModelsFile {
  const src = (raw ?? {}) as { models?: unknown; selected?: unknown; video?: unknown };
  const list = Array.isArray(src.models) ? src.models : [];
  const builtinIds = new Set(BUILTIN.map((m) => m.id));
  const models: WorkbenchModel[] = [...BUILTIN];
  const seen = new Set(builtinIds);
  for (const item of list) {
    const e = item as Partial<WorkbenchModel> | null;
    if (!e || typeof e.id !== "string") continue;
    const id = e.id.trim();
    if (id === "" || seen.has(id)) continue;
    const kind = normalizeKind(e.kind);
    if (kind === null) continue;
    const model = typeof e.model === "string" ? e.model.trim() : "";
    if (model === "") continue;
    seen.add(id);
    models.push({
      id,
      kind,
      label: typeof e.label === "string" && e.label.trim() !== "" ? e.label.trim() : model,
      model,
      baseUrl: typeof e.baseUrl === "string" ? e.baseUrl.trim() : "",
    });
  }

  const picked = (src.selected ?? {}) as Partial<Record<WorkbenchKind, unknown>>;
  const selected: Record<WorkbenchKind, string> = { text: "", image: "", video: "" };
  for (const kind of WORKBENCH_KINDS) {
    const list2 = models.filter((m) => m.kind === kind);
    const wanted = typeof picked[kind] === "string" ? (picked[kind] as string) : "";
    selected[kind] = list2.some((m) => m.id === wanted) ? wanted : (list2[0]?.id ?? "");
  }
  return { models, selected, video: normalizeOptimize(src.video) };
}
