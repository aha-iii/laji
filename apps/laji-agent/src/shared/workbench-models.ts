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
}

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

/**
 * 收敛成合法形状：内置项永远在最前（用户删不掉），未知 kind / 空模型名一律丢掉，
 * 选中项必须存在，否则退回该类第一条。
 *
 * 内置项以 `BUILTIN` 为准而不是读盘值：老文件里若留下改过的内置项，按内置覆盖，
 * 免得界面显示一套、生成时用另一套。
 */
export function normalizeWorkbenchModels(raw: unknown): WorkbenchModelsFile {
  const src = (raw ?? {}) as { models?: unknown; selected?: unknown };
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
  return { models, selected };
}
