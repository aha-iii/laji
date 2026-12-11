/**
 * 皮肤包（skin pack）契约 —— zip 动态安装的 CSS 换肤层。
 *
 * 包结构（zip 根或一级子目录里放 skin.json）：
 *
 *   skin.json   清单：id / name / accents（可选）/ skeleton（可选）/ chrome（可选）/ theme（可选）
 *   skin.css    样式表，选择器必须作用域在 `[data-workbench-skin="<id>"]` 下
 *   assets/**   任意静态资源（字体 / 纹理图），skin.css 用相对路径引用
 *
 * 安装目的地：`userData/skins/<id>/`。同 id 重复安装 = 原子替换（先装临时目录再换名）。
 *
 * 包皮肤 = 「骨架 + 动态注入的 CSS」：`skeleton` 声明用哪套编译进 exe 的组件骨架
 * （mystic / food / terminal，缺省 default = 内置 ChatView），CSS 由包提供并作用域在
 * 包 id 上。骨随 exe 升级，皮随 zip 替换 —— 包不携带、也不执行任何组件代码。
 * `chrome` 可选声明原生窗控条配色，未声明时按主题兜底。
 */

export const SKIN_MANIFEST_FILE = "skin.json";
export const SKIN_STYLESHEET_FILE = "skin.css";

/** 皮肤包 id 约束：目录名 = 清单 id，同时是 CSS 作用域键，必须可安全做路径段。 */
const SKIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isValidSkinPackId(id: string): boolean {
  return SKIN_ID_RE.test(id);
}

export interface SkinPackManifest {
  /** 与安装目录同名；同时写入 `workbenchSkin` 设置值。 */
  id: string;
  /** 设置页 / 快切弹层显示名。 */
  name: string;
  /** 配色变体（如 "xuanjin"）；缺省 = 无变体。 */
  accents: string[];
  /**
   * 配色变体 → 选择器色板（可选）。清单里可以写 6 位 hex 主色（如 "#e5698f"）或
   * { bg?, fg?, accent? } 三件套，parseSkinPackManifest 会归一化成下面的全量三件套
   * （省略项按主色 + 包 theme 派生）。未声明的变体在设置 UI 用通用兜底色。
   */
  accentColors?: Record<string, { bg: string; fg: string; accent: string }>;
  /**
   * 配色变体 → 显示名（可选，键必须在 accents 内）。声明后快切弹层的配色卡
   * 显示这里的名字，而不是变体 id（"calm" 这类 id 对用户没意义）。
   */
  accentNames?: Record<string, string>;
  /** 缺省配色变体（可选）；缺省 = accents 第一项。必须在 accents 内。 */
  defaultAccent?: string;
  /** 一句话描述（可选，设置页卡片副文案）。 */
  description?: string;
  /** 组件骨架 id（"mystic" | "food" | "terminal"），缺省 = default（内置 ChatView）。 */
  skeleton?: string;
  /**
   * 侧栏可折叠（可选）：声明后内置侧栏变成「图标轨 ↔ 完整列表」两态，
   * 收起时点击品牌位展开、展开时头部右侧出现收起键，状态留在 localStorage。
   * 只在 default 骨架上生效；包用 CSS 控制两态外观。
   */
  sidebarCollapse?: boolean;
  /** 原生窗控条配色（可选）；缺省按主题兜底。 */
  chrome?: { color: string; symbolColor: string };
  /**
   * 包要求的整壳主题（可选）。声明后激活该皮肤时强制切到该主题 —— 否则壳层其余部分
   * （消息流、面板、弹层）仍按用户主题渲染，暗色包在亮色主题下会漏出一堆白底。
   * 缺省 = 跟随用户主题（适合做成两套 token 都兼容的包，或 default 骨架浅色包）。
   */
  theme?: "dark" | "light";
  /**
   * 按配色变体覆盖整壳主题（可选，键必须在 accents 内）。缺省回落到 `theme`。
   * 一个包里深浅混排时用：浅色变体声明 light，其余跟包级 theme。
   */
  themeByAccent?: Record<string, "dark" | "light">;
  /**
   * 按配色变体覆盖原生窗控条配色（可选，键必须在 accents 内）。缺省回落到 `chrome`。
   * 给「一个包多套底色」用：深色变体一条深海色，浅色变体一条白条。
   */
  chromeByAccent?: Record<string, { color: string; symbolColor: string }>;
  /** 预览图路径（可选，包根目录相对路径，可为子目录；png/jpg/webp/gif/svg，≤2MB）。设置页卡片与大预览直接展示。 */
  preview?: string;
  /** 按背景图的预览（可选）：键 = backgrounds 项或 ""（显式无背景），值 = 预览图路径。 */
  previewByBackground?: Record<string, string>;
  /**
   * 背景图清单（可选）：包根目录相对路径的图片（可为子目录，规则同 preview）。
   * 声明后设置页 / 快切弹层出现「背景图」选择条，选中项以 data URL 注入
   * `--laji-skin-wallpaper` 变量，包 CSS 用 `var(--laji-skin-wallpaper)` 消费。
   */
  backgrounds?: string[];
  /**
   * 缺省背景图（可选）；缺省 = backgrounds 第一张。必须在 backgrounds 内。
   * 用户未在设置里显式选择（含显式清空）时用它，包作者可指定开箱默认壁纸。
   */
  defaultBackground?: string;
  /**
   * 吉祥物清单（可选，≤4）：工作台两侧空白区的互动小玩偶。file 为包根目录相对路径
   * svg/png（规则同 preview）；slot 决定摆位；size 为显示宽度 px（缺省 84）。
   * svg 会被渲染层**内联注入**（这样包内可用 class 做眨眼等内部动画），png 走 img。
   */
  mascots?: SkinPackMascot[];
  /**
   * 候选池（可选，≤24）：可手动放进工作台的公仔清单，不参与自动摆放。
   * 与 mascots 的区别是「先列出来，用户自己挑」——在候选面板里逐个点选放入，
   * 放上去之后位置可自由拖动，并按包 + 文件名记忆。
   */
  mascotPool?: SkinPackMascotPick[];
}

/** 候选池里的一只公仔：只有文件和尺寸，摆位由用户自己拖出来决定。 */
export interface SkinPackMascotPick {
  /** 包根目录相对路径 svg/png（规则同 preview）。 */
  file: string;
  /** 显示宽度 px，缺省 84。 */
  size?: number;
}

/** 一只吉祥物的摆位声明。 */
export interface SkinPackMascot {
  /** 包根目录相对路径 svg/png（可为子目录；svg 优先，支持内部动画类名）。 */
  file: string;
  /** 摆位：会话区四角空白区。 */
  slot: "left-top" | "left-bottom" | "right-top" | "right-bottom";
  /** 显示宽度 px，缺省 84；高度按 svg/img 固有比例。 */
  size?: number;
}

/** 设置页 / 弹层里的一张皮肤包卡片（主进程扫描结果）。 */
export interface SkinPackCard {
  id: string;
  name: string;
  accents: string[];
  /** 已解析的变体色板（accentColors 声明 → {bg,fg,accent} 全量）；未声明的变体不在表里。 */
  accentColors?: Record<string, { bg: string; fg: string; accent: string }>;
  /** 已解析的变体显示名（键必定是 accents 成员）；未声明 = 配色卡显示变体 id。 */
  accentNames?: Record<string, string>;
  /** 包声明的缺省变体；缺省 = accents 第一项（App/settings 两侧回落用）。 */
  defaultAccent?: string;
  description?: string;
  /** 组件骨架 id；缺省 = default 骨架。 */
  skeleton?: string;
  /** 侧栏可折叠；缺省 = 不折叠（侧栏宽度固定）。 */
  sidebarCollapse?: boolean;
  /** 原生窗控条配色；缺省 = 主题兜底。 */
  chrome?: { color: string; symbolColor: string };
  /** 包要求的整壳主题；缺省 = 跟随用户主题。 */
  theme?: "dark" | "light";
  /** 按配色变体覆盖整壳主题；缺省回落到 `theme`。 */
  themeByAccent?: Record<string, "dark" | "light">;
  /** 按配色变体覆盖原生窗控条配色；缺省回落到 `chrome`。 */
  chromeByAccent?: Record<string, { color: string; symbolColor: string }>;
  /** 预览图文件名（包根目录内）；缺省 = 无，UI 画默认示意图。 */
  preview?: string;
  /**
   * 按背景图的预览（可选）：键 = backgrounds 文件名或 ""（显式无背景），
   * 值 = 包根目录预览图文件名。选中的背景命中键时，设置页大预览换用该图。
   */
  previewByBackground?: Record<string, string>;
  /** 背景图文件名列表（包根目录内）；缺省 = 无背景选择条。 */
  backgrounds: string[];
  /** 包声明的缺省背景图；缺省 = backgrounds 第一张。 */
  defaultBackground?: string;
  /** 吉祥物摆位清单（包根目录内）；缺省 = 不显示玩偶。 */
  mascots: SkinPackMascot[];
  /** 候选池（包根目录内）：可手动放进工作台的公仔；缺省 = 无候选面板。 */
  mascotPool?: SkinPackMascotPick[];
  /** 目录 mtime（ms）。重复安装同一 id 后数值变化，renderer 用它作 CSS 缓存键。 */
  rev: number;
  /**
   * 随安装包自带（`<resources>/skins`）：开箱铺到 userData，UI 里与内置皮肤同组、
   * 不提供卸载。用户自装的同 id 包会被启动流程重置回自带版本，因此不能当普通包删。
   */
  bundled?: boolean;
}

/** 用户壁纸库中的一张（`userData/skin-wallpapers/` 扁平文件）。 */
export interface SkinWallpaperDto {
  file: string;
  /** 字节数，设置页用来显示体积、主进程用来卡上限。 */
  size: number;
}

/** 预览图扩展名 → data URL 的 mime。白名单外一律拒收。 */
export const SKIN_PREVIEW_MIME: ReadonlyMap<string, string> = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".svg", "image/svg+xml"],
]);

/** 预览图大小上限（bytes）。base64 后再塞 IPC，别让一张图拖垮通道。 */
export const SKIN_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

/**
 * 安全面校验：包根目录**相对**图片名，扁平（"bg.png"）或多级子目录（"previews/pattern.jpg"）。
 * 禁止反斜杠 / 盘符 / 绝对路径 / ".." 段；扩展名在白名单内。
 */
export function isValidSkinPreviewName(name: string): boolean {
  if (typeof name !== "string" || name === "" || name.length > 128) return false;
  if (name.includes("\\") || name.includes(":")) return false;
  if (name.startsWith("/") || name.endsWith("/")) return false;
  const segments = name.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") return false;
  }
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  // 扩展名段必须落在最后一段（名字本体里允许出现别的点）。
  const lastSlash = name.lastIndexOf("/");
  if (lastSlash >= 0 && dot < lastSlash) return false;
  return SKIN_PREVIEW_MIME.has(name.slice(dot).toLowerCase());
}

/** 解析 + 校验清单原文；非法清单返回 null（调用方报错给用户，不静默丢弃）。 */
export function parseSkinPackManifest(raw: unknown): SkinPackManifest | null {
  if (raw === null || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o.id === "string" ? o.id.trim() : "";
  const name = typeof o.name === "string" ? o.name.trim() : "";
  if (!isValidSkinPackId(id) || name === "") return null;
  const accents = Array.isArray(o.accents)
    ? o.accents.filter((a): a is string => typeof a === "string" && /^[a-z0-9_-]{1,32}$/.test(a))
    : [];
  const description = typeof o.description === "string" && o.description.trim() !== "" ? o.description.trim() : undefined;
  const skeleton =
    typeof o.skeleton === "string" && /^[a-z0-9_-]{1,32}$/.test(o.skeleton) ? o.skeleton : undefined;
  const sidebarCollapse = o.sidebarCollapse === true ? true : undefined;
  let chrome: SkinPackManifest["chrome"];
  if (
    o.chrome !== null &&
    typeof o.chrome === "object" &&
    typeof (o.chrome as Record<string, unknown>).color === "string" &&
    /^#[0-9a-fA-F]{6}$/.test((o.chrome as Record<string, unknown>).color as string) &&
    typeof (o.chrome as Record<string, unknown>).symbolColor === "string" &&
    /^#[0-9a-fA-F]{6}$/.test((o.chrome as Record<string, unknown>).symbolColor as string)
  ) {
    chrome = {
      color: (o.chrome as Record<string, unknown>).color as string,
      symbolColor: (o.chrome as Record<string, unknown>).symbolColor as string,
    };
  }
  const preview = typeof o.preview === "string" && isValidSkinPreviewName(o.preview) ? o.preview : undefined;
  const theme = o.theme === "dark" || o.theme === "light" ? o.theme : undefined;
  // 按变体的主题 / 窗控配色：键必须是 accents 成员，值形态同包级声明。
  const parseTheme = (v: unknown) => (v === "dark" || v === "light" ? v : undefined);
  const parseChrome = (v: unknown) => {
    if (v === null || typeof v !== "object") return undefined;
    const co = v as Record<string, unknown>;
    const HEX = /^#[0-9a-fA-F]{6}$/;
    if (typeof co.color !== "string" || !HEX.test(co.color)) return undefined;
    if (typeof co.symbolColor !== "string" || !HEX.test(co.symbolColor)) return undefined;
    return { color: co.color, symbolColor: co.symbolColor };
  };
  let themeByAccent: Record<string, "dark" | "light"> | undefined;
  if (o.themeByAccent !== null && typeof o.themeByAccent === "object") {
    const entries = Object.entries(o.themeByAccent as Record<string, unknown>)
      .filter(([k]) => accents.includes(k))
      .map(([k, v]) => [k, parseTheme(v)] as const)
      .filter((e): e is readonly [string, "dark" | "light"] => e[1] !== undefined);
    if (entries.length > 0) themeByAccent = Object.fromEntries(entries) as Record<string, "dark" | "light">;
  }
  let chromeByAccent: Record<string, { color: string; symbolColor: string }> | undefined;
  if (o.chromeByAccent !== null && typeof o.chromeByAccent === "object") {
    const entries = Object.entries(o.chromeByAccent as Record<string, unknown>)
      .filter(([k]) => accents.includes(k))
      .map(([k, v]) => [k, parseChrome(v)] as const)
      .filter((e): e is readonly [string, { color: string; symbolColor: string }] => e[1] !== undefined);
    if (entries.length > 0) chromeByAccent = Object.fromEntries(entries);
  }
  const backgrounds = Array.isArray(o.backgrounds)
    ? [...new Set(o.backgrounds.filter((b): b is string => isValidSkinPreviewName(b)))]
    : [];
  // 缺省变体 / 缺省背景图：必须是各自列表的成员，否则忽略（回落第一项）。
  const defaultAccent =
    typeof o.defaultAccent === "string" && accents.includes(o.defaultAccent) ? o.defaultAccent : undefined;
  const defaultBackground =
    typeof o.defaultBackground === "string" && backgrounds.includes(o.defaultBackground) ? o.defaultBackground : undefined;
  // 变体色板：键必须是 accents 成员；值 = hex 主色（派生 bg/fg）或 {bg?,fg?,accent?} 三件套。
  let accentColors: Record<string, { bg: string; fg: string; accent: string }> | undefined;
  if (o.accentColors !== null && typeof o.accentColors === "object") {
    const HEX = /^#[0-9a-fA-F]{6}$/;
    const derive = (main: string): { bg: string; fg: string; accent: string } =>
      theme === "dark"
        ? { bg: `color-mix(in srgb, ${main} 22%, #0c0a10)`, fg: `color-mix(in srgb, ${main} 55%, #e8e4ee)`, accent: main }
        : { bg: `color-mix(in srgb, ${main} 10%, #ffffff)`, fg: `color-mix(in srgb, ${main} 45%, #2a2738)`, accent: main };
    const entries: [string, { bg: string; fg: string; accent: string }][] = [];
    for (const [k, v] of Object.entries(o.accentColors as Record<string, unknown>)) {
      if (!accents.includes(k)) continue;
      if (typeof v === "string") {
        if (HEX.test(v)) entries.push([k, derive(v)]);
      } else if (v !== null && typeof v === "object") {
        const vo = v as Record<string, unknown>;
        const hex = (x: unknown) => (typeof x === "string" && HEX.test(x) ? x : undefined);
        const accent = hex(vo.accent) ?? hex(vo.fg) ?? hex(vo.bg);
        if (accent === undefined) continue;
        const d = derive(accent);
        entries.push([k, { bg: hex(vo.bg) ?? d.bg, fg: hex(vo.fg) ?? d.fg, accent }]);
      }
    }
    if (entries.length > 0) accentColors = Object.fromEntries(entries);
  }
  // 变体显示名：键必须是 accents 成员，值非空且不过长；否则忽略（配色卡回落 id）。
  let accentNames: Record<string, string> | undefined;
  if (o.accentNames !== null && typeof o.accentNames === "object") {
    const entries = Object.entries(o.accentNames as Record<string, unknown>)
      .filter(([k, v]) => accents.includes(k) && typeof v === "string" && v.trim().length > 0)
      .map(([k, v]) => [k, (v as string).trim().slice(0, 24)] as const);
    if (entries.length > 0) accentNames = Object.fromEntries(entries);
  }
  // 按背景图的预览映射：键必须是 backgrounds 成员或 ""（无背景），值必须是合法预览文件名。
  let previewByBackground: Record<string, string> | undefined;
  if (o.previewByBackground !== null && typeof o.previewByBackground === "object") {
    const entries = Object.entries(o.previewByBackground as Record<string, unknown>).filter(
      ([k, v]) => (k === "" || backgrounds.includes(k)) && typeof v === "string" && isValidSkinPreviewName(v),
    );
    if (entries.length > 0) previewByBackground = Object.fromEntries(entries) as Record<string, string>;
  }
  let mascots: SkinPackMascot[] | undefined;
  if (Array.isArray(o.mascots)) {
    const seen = new Set<string>();
    mascots = o.mascots.filter((m): m is SkinPackMascot => {
      if (m === null || typeof m !== "object") return false;
      const mo = m as Record<string, unknown>;
      if (typeof mo.file !== "string" || !isValidSkinPreviewName(mo.file)) return false;
      if (mo.slot !== "left-top" && mo.slot !== "left-bottom" && mo.slot !== "right-top" && mo.slot !== "right-bottom") return false;
      if (mo.size !== undefined && (typeof mo.size !== "number" || mo.size < 40 || mo.size > 200)) return false;
      // 同一摆位只留第一只，避免叠加。
      if (seen.has(mo.slot)) return false;
      seen.add(mo.slot);
      return true;
    }).slice(0, 4);
    if (mascots.length === 0) mascots = undefined;
  }
  // 候选池：同一份文件名规则，但 slot 无意义（摆位由用户拖出），按 file 去重。
  let mascotPool: SkinPackMascotPick[] | undefined;
  if (Array.isArray(o.mascotPool)) {
    const seenFiles = new Set<string>();
    mascotPool = o.mascotPool
      .filter((m): m is SkinPackMascotPick => {
        if (m === null || typeof m !== "object") return false;
        const mo = m as Record<string, unknown>;
        if (typeof mo.file !== "string" || !isValidSkinPreviewName(mo.file)) return false;
        if (mo.size !== undefined && (typeof mo.size !== "number" || mo.size < 40 || mo.size > 200)) return false;
        if (seenFiles.has(mo.file)) return false;
        seenFiles.add(mo.file);
        return true;
      })
      .slice(0, 24);
    if (mascotPool.length === 0) mascotPool = undefined;
  }
  return {
    id,
    name,
    accents: [...new Set(accents)],
    accentColors,
    accentNames,
    defaultAccent,
    description,
    skeleton,
    sidebarCollapse,
    chrome,
    preview,
    theme,
    themeByAccent,
    chromeByAccent,
    backgrounds: backgrounds.length > 0 ? backgrounds : undefined,
    defaultBackground,
    previewByBackground,
    mascots,
    mascotPool,
  };
}

export function isSkinPackCard(v: unknown): v is SkinPackCard {
  if (v === null || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.id === "string" &&
    isValidSkinPackId(o.id) &&
    typeof o.name === "string" &&
    typeof o.rev === "number" &&
    Array.isArray(o.accents) &&
    Array.isArray(o.backgrounds) &&
    Array.isArray(o.mascots) &&
    (o.theme === undefined || o.theme === "dark" || o.theme === "light")
  );
}
