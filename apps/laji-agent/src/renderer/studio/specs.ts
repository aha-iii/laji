/**
 * 创造模式 · 工作台模板。
 *
 * 一个「工作台」是一份声明式 spec：`{ id, name, tagline, icon, pages[] }`，每页若干块。
 * 渲染器只认这几种块，因此新工作台是数据，不是新组件 —— 「新建工作台」只需要塞一条 spec
 * 进 `studio/store.ts` 的列表里。
 *
 * 这里只放**内置模板**。用户自建的 spec 与当前选中项在 store 里，两者合并后再给 UI。
 */

export type BlockType = "hero" | "composer" | "gallery" | "table" | "notes" | "list" | "flow";

export interface StudioParam {
  key: string;
  value: string;
  options?: readonly string[];
}

export interface StudioSkill {
  name: string;
  on: boolean;
}

export interface HeroBlock {
  type: "hero";
  title: string;
  sub: string;
  chips: readonly string[];
}

export interface ComposerBlock {
  type: "composer";
  placeholder: string;
  slots: readonly string[];
  params: readonly StudioParam[];
  skills: readonly StudioSkill[];
  cost: number;
}

export interface GalleryBlock {
  type: "gallery";
  /** 空态提示：没有真实产物时显示这句，不画假缩略图。 */
  empty: string;
}

export interface TableBlock {
  type: "table";
  columns: readonly string[];
  rows: readonly (readonly string[])[];
  /** 镜头表：每行可以单独投成一次生成。 */
  shots?: true;
}

export interface NotesBlock {
  type: "notes";
  items: readonly (readonly [string, string])[];
}

export interface ListBlock {
  type: "list";
  items: readonly { title: string; sub: string }[];
}

export interface FlowBlock {
  type: "flow";
  nodes: readonly { id: string; label: string }[];
  edges: readonly (readonly [string, string])[];
}

export type StudioBlock =
  | HeroBlock
  | ComposerBlock
  | GalleryBlock
  | TableBlock
  | NotesBlock
  | ListBlock
  | FlowBlock;

export interface StudioPage {
  id: string;
  name: string;
  blocks: readonly StudioBlock[];
}

export interface StudioSpec {
  id: string;
  name: string;
  tagline: string;
  /** 侧栏图标名（取自内置 sprite 的 id 后缀，如 "film"、"brush"）。 */
  icon: string;
  builtin: boolean;
  /** 旧标记：上一版短剧被存成独立 spec，读盘时照它并回短剧列表（见 store 的 migrateLegacyDramas）。 */
  drama?: true;
  pages: readonly StudioPage[];
}

const hero = (title: string, sub: string, chips: readonly string[]): HeroBlock => ({
  type: "hero",
  title,
  sub,
  chips,
});
const composer = (
  placeholder: string,
  slots: readonly string[],
  params: readonly StudioParam[],
  skills: readonly StudioSkill[],
  cost: number,
): ComposerBlock => ({ type: "composer", placeholder, slots, params, skills, cost });
const gallery = (empty: string): GalleryBlock => ({ type: "gallery", empty });
const table = (columns: readonly string[], rows: readonly (readonly string[])[], shots?: true): TableBlock => ({
  type: "table",
  columns,
  rows,
  ...(shots === true ? { shots: true as const } : {}),
});
const notes = (items: readonly (readonly [string, string])[]): NotesBlock => ({ type: "notes", items });
const list = (items: readonly { title: string; sub: string }[]): ListBlock => ({ type: "list", items });
const flow = (nodes: readonly { id: string; label: string }[], edges: readonly (readonly [string, string])[]): FlowBlock => ({
  type: "flow",
  nodes,
  edges,
});

/** 视频创作工作台：创作 → 分镜 → 资产 → 画布 → 工具。 */
function videoStudio(): StudioSpec {
  return {
    id: "video-studio",
    name: "造梦AI",
    tagline: "脚本 · 分镜 · 成片，一条线走完",
    icon: "film",
    builtin: true,
    pages: [
      {
        id: "create",
        name: "创作",
        blocks: [
          hero("今天想拍什么？", "写一句需求，模型、工具、产物落盘都由这台机器接管。", [
            "已接上当前会话",
            "产物落在工作区",
          ]),
          composer(
            "描述画面：镜头、光线、节奏，不想要的也写上…",
            ["参考图", "主角", "场景"],
            [
              { key: "时长", value: "10s", options: ["5s", "10s", "15s"] },
              { key: "画幅", value: "9:16", options: ["9:16", "16:9", "1:1"] },
            ],
            [
              { name: "分镜", on: true },
              { name: "口播", on: true },
              { name: "字幕", on: false },
            ],
            10,
          ),
          gallery("还没有产物。在上面的输入框写下需求，成片会出现在这里。"),
        ],
      },
      {
        id: "story",
        name: "分镜",
        blocks: [
          table(
            ["镜头", "画面", "时长", "状态"],
            [
              ["1", "雨夜街头，霓虹反光，主角背影入画", "4s", "待生成"],
              ["2", "回头特写，雨水顺着下颌滴落", "3s", "待生成"],
              ["3", "拉远，城市灯海吞没人影", "3s", "待生成"],
            ],
            true,
          ),
          notes([
            ["主角", "阿岚 · 三个角度已锁脸"],
            ["场景", "雨夜街区 · 复用上一支片"],
            ["风格", "冷调霓虹，颗粒感 35mm"],
          ]),
        ],
      },
      {
        id: "canvas",
        name: "画布",
        blocks: [
          flow(
            [
              { id: "a", label: "参考图" },
              { id: "b", label: "提示词" },
              { id: "c", label: "生成" },
              { id: "d", label: "分镜" },
              { id: "e", label: "成片" },
            ],
            [
              ["a", "c"],
              ["b", "c"],
              ["c", "d"],
              ["d", "e"],
            ],
          ),
        ],
      },
      {
        id: "assets",
        name: "资产",
        blocks: [gallery("工作区里还没有素材。生成后的产物、粘过的参考图会挂在这一页。")],
      },
      {
        id: "tools",
        name: "工具",
        blocks: [
          table(
            ["工具", "用途", "状态"],
            [
              ["视频生成", "文生视频 / 图生视频", "随会话可用"],
              ["锁脸", "主角一致性", "随会话可用"],
              ["口播克隆", "固定声线", "需要先挂载"],
            ],
          ),
          list([
            { title: "技能与专家", sub: "在底部「设置」里挂载，挂上就进这一页" },
            { title: "连接器", sub: "外部数据源同样在设置里管理" },
          ]),
        ],
      },
    ],
  };
}

/** 创意设计工作台：灵感 → 版式 → 资产 → 规范。 */
function designStudio(): StudioSpec {
  return {
    id: "design-studio",
    name: "创意设计",
    tagline: "灵感 · 版式 · 品牌规范",
    icon: "brush",
    builtin: true,
    pages: [
      {
        id: "create",
        name: "创作",
        blocks: [
          hero("今天做什么？", "海报、封面、一套视觉，先说要什么，再一起定方向。", ["已接上当前会话"]),
          composer(
            "描述用途、尺寸、风格，参考品牌规范也可以直接说…",
            ["参考图", "品牌色"],
            [
              { key: "尺寸", value: "1024×1024", options: ["1024×1024", "1792×1024", "1024×1792"] },
              { key: "密度", value: "中", options: ["简", "中", "密"] },
            ],
            [
              { name: "品牌规范", on: true },
              { name: "出三版", on: false },
            ],
            6,
          ),
          gallery("还没有设计稿。写下需求后，出的稿会排在这里。"),
        ],
      },
      {
        id: "system",
        name: "规范",
        blocks: [
          notes([
            ["主色", "#1F6FEB · 交互与强调"],
            ["中性", "3 级灰阶，正文不用纯黑"],
            ["圆角", "8 / 12 / 20 三档"],
            ["字号", "12 / 14 / 16 / 20 / 28"],
          ]),
          table(
            ["组件", "用途", "状态"],
            [
              ["按钮", "主 / 次 / 危险三态", "已定"],
              ["卡片", "内容容器", "已定"],
              ["图表", "数据展示", "待定"],
            ],
          ),
        ],
      },
      {
        id: "assets",
        name: "资产",
        blocks: [gallery("工作区里还没有视觉资产。")],
      },
    ],
  };
}

/** 写作工作台：正文 → 大纲 → 素材 → 发布。 */
function writingStudio(): StudioSpec {
  return {
    id: "writing-studio",
    name: "写作",
    tagline: "大纲 · 正文 · 素材 · 发布",
    icon: "pen",
    builtin: true,
    pages: [
      {
        id: "create",
        name: "创作",
        blocks: [
          hero("这一篇写什么？", "给个题目和读者，剩下的结构和初稿交给会话。", ["已接上当前会话"]),
          composer(
            "题目、读者、想要的语气…",
            ["参考材料"],
            [
              { key: "字数", value: "1500", options: ["800", "1500", "3000"] },
              { key: "语气", value: "克制", options: ["克制", "热情", "学术"] },
            ],
            [{ name: "先出大纲", on: true }],
            4,
          ),
          gallery("还没有稿子。"),
        ],
      },
      {
        id: "outline",
        name: "大纲",
        blocks: [
          table(
            ["小节", "要说的", "字数"],
            [
              ["开场", "用一个具体场景把读者拉进来", "300"],
              ["中段", "三个证据，每个一段", "900"],
              ["收尾", "回扣开场，给一个可执行的下一步", "300"],
            ],
          ),
        ],
      },
      {
        id: "assets",
        name: "素材",
        blocks: [gallery("还没有引用素材。")],
      },
    ],
  };
}

export function builtinSpecs(): readonly StudioSpec[] {
  return [videoStudio(), designStudio(), writingStudio()];
}

export function findBlock<P extends StudioBlock["type"]>(
  spec: StudioSpec,
  pageId: string,
  type: P,
): Extract<StudioBlock, { type: P }> | null {
  const page = spec.pages.find((p) => p.id === pageId);
  const block = page?.blocks.find((b) => b.type === type);
  return (block as Extract<StudioBlock, { type: P }> | undefined) ?? null;
}
