/**
 * 短剧入口页的选项数据（原型 01-原型源码/index.html 的 shLayer 段照抄）。
 *
 * 抽出来单独放，是因为弹层、摘要条、spec-chip 三处都要读同一份，
 * 分散在组件里会各自飘。
 */

import ballShot from "../../assets/studio/ball.jpg";
import candleShot from "../../assets/studio/candle.jpg";
import flowerShot from "../../assets/studio/flower.jpg";
import potShot from "../../assets/studio/pot.jpg";
import purpleShot from "../../assets/studio/purple.jpg";
import rainShot from "../../assets/studio/rain.jpg";
import wideShot from "../../assets/studio/wide.jpg";

export const V8_THUMBS = {
  ball: ballShot,
  candle: candleShot,
  flower: flowerShot,
  pot: potShot,
  purple: purpleShot,
  rain: rainShot,
  wide: wideShot,
} as const;

export type V8StyleCat = "live" | "2d" | "3d" | "mine";

export type V8StyleItem = {
  name: string;
  short: string;
  cat: V8StyleCat;
  desc: string;
  thumb: string;
  filter?: string;
};

export const V8_STYLE_TABS: readonly { key: V8StyleCat | "official"; label: string }[] = [
  { key: "official", label: "官方" },
  { key: "mine", label: "我的" },
  { key: "live", label: "真人" },
  { key: "2d", label: "2D" },
  { key: "3d", label: "3D" },
];

export const V8_STYLES: readonly V8StyleItem[] = [
  { name: "电影写实", short: "电影写实", cat: "live", desc: "自然光 · 胶片颗粒", thumb: V8_THUMBS.rain },
  {
    name: "港风胶片",
    short: "港风胶片",
    cat: "live",
    desc: "霓虹夜景 · 高饱和",
    thumb: V8_THUMBS.rain,
    filter: "saturate(1.5) brightness(1.05)",
  },
  {
    name: "都市冷调",
    short: "都市冷调",
    cat: "live",
    desc: "冷灰低照度 · 硬光",
    thumb: V8_THUMBS.wide,
    filter: "saturate(.62) brightness(.92)",
  },
  { name: "日系清新", short: "日系清新", cat: "live", desc: "高调柔光 · 低对比", thumb: V8_THUMBS.flower },
  { name: "暗黑哥特", short: "暗黑哥特", cat: "2d", desc: "高反差 · 冷紫", thumb: V8_THUMBS.purple },
  {
    name: "国风工笔",
    short: "国风工笔",
    cat: "2d",
    desc: "绢本质感 · 青绿",
    thumb: V8_THUMBS.candle,
    filter: "sepia(.35) hue-rotate(-12deg) saturate(.9)",
  },
  {
    name: "赛博霓虹",
    short: "赛博霓虹",
    cat: "3d",
    desc: "湿面反射 · 青紫",
    thumb: V8_THUMBS.rain,
    filter: "hue-rotate(55deg) saturate(1.6)",
  },
  {
    name: "三维动画",
    short: "三维动画",
    cat: "3d",
    desc: "圆润材质 · 柔和补光",
    thumb: V8_THUMBS.pot,
    filter: "saturate(1.25) contrast(1.05)",
  },
  { name: "药锅荧光 · 我的", short: "药锅荧光", cat: "mine", desc: "自定义 · 参考图 2 张", thumb: V8_THUMBS.pot },
  { name: "黄昏剪影 · 我的", short: "黄昏剪影", cat: "mine", desc: "自定义 · 参考图 1 张", thumb: V8_THUMBS.ball },
];

export type V8GenreCat = "city" | "love" | "mystery" | "costume" | "fantasy";

export const V8_GENRE_TABS: readonly { key: V8GenreCat | "all"; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "city", label: "都市" },
  { key: "love", label: "情感" },
  { key: "mystery", label: "悬疑" },
  { key: "costume", label: "古装" },
  { key: "fantasy", label: "奇幻" },
];

export const V8_GENRES: readonly { name: string; cat: V8GenreCat }[] = [
  { name: "都市日常", cat: "city" },
  { name: "职场博弈", cat: "city" },
  { name: "豪门恩怨", cat: "city" },
  { name: "逆袭打脸", cat: "city" },
  { name: "重生复仇", cat: "city" },
  { name: "战神归来", cat: "city" },
  { name: "甜宠", cat: "love" },
  { name: "先婚后爱", cat: "love" },
  { name: "追妻火葬场", cat: "love" },
  { name: "家庭伦理", cat: "love" },
  { name: "破镜重圆", cat: "love" },
  { name: "双强联姻", cat: "love" },
  { name: "悬疑推理", cat: "mystery" },
  { name: "犯罪追凶", cat: "mystery" },
  { name: "无限流", cat: "mystery" },
  { name: "规则怪谈", cat: "mystery" },
  { name: "密室逃生", cat: "mystery" },
  { name: "罪案翻案", cat: "mystery" },
  { name: "古装权谋", cat: "costume" },
  { name: "宫斗宅斗", cat: "costume" },
  { name: "玄幻仙侣", cat: "costume" },
  { name: "武侠江湖", cat: "costume" },
  { name: "穿书逆袭", cat: "costume" },
  { name: "女帝", cat: "costume" },
  { name: "都市异能", cat: "fantasy" },
  { name: "记忆交易", cat: "fantasy" },
  { name: "身份错位", cat: "fantasy" },
  { name: "家族秘辛", cat: "fantasy" },
  { name: "时间循环", cat: "fantasy" },
  { name: "异能觉醒", cat: "fantasy" },
];

/** 画布弹层的比例卡：box 尺寸照原型写死，保证五张卡视觉高度一致。 */
export const V8_RATIOS: readonly { ratio: string; sub: string; w: number; h: number }[] = [
  { ratio: "9:16", sub: "红果 · 抖音", w: 30, h: 53 },
  { ratio: "16:9", sub: "YouTube · B站", w: 62, h: 35 },
  { ratio: "4:5", sub: "信息流", w: 38, h: 48 },
  { ratio: "1:1", sub: "方图", w: 44, h: 44 },
  { ratio: "21:9", sub: "宽银幕", w: 66, h: 28 },
];

export const V8_RESOLUTIONS: readonly { key: string; label: string }[] = [
  { key: "480P", label: "480P 预览" },
  { key: "720P", label: "720P 交付" },
  { key: "1080P", label: "1080P 精品" },
];

export const V8_FPS: readonly { key: number; label: string }[] = [
  { key: 24, label: "24 fps 原生" },
  { key: 48, label: "48 fps 补帧" },
];

export const V8_EPISODE_COUNTS: readonly number[] = [10, 20, 40, 60, 80];
export const V8_EPISODE_DURS: readonly number[] = [60, 90, 120];
export const V8_MARKETS: readonly string[] = ["中国", "北美", "东南亚", "日韩"];
export const V8_AUDIENCES: readonly string[] = ["男频", "女频", "全龄"];
export const V8_PLATFORMS: readonly string[] = ["红果", "抖音", "快手", "ReelShort"];

export type V8PickCat = "逆袭" | "悬疑" | "古装" | "奇幻";

export type V8PickItem = {
  title: string;
  cat: V8PickCat;
  logline: string;
  tags: readonly string[];
  thumb: string;
};

export const V8_PICK_TABS: readonly { key: V8PickCat | "all"; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "逆袭", label: "逆袭" },
  { key: "悬疑", label: "悬疑" },
  { key: "古装", label: "古装" },
  { key: "奇幻", label: "奇幻" },
];

export const V8_PICKS: readonly V8PickItem[] = [
  {
    title: "女巫的药",
    cat: "逆袭",
    logline: "女巫用一锅药换走整座镇子的记忆，磨药的学徒成了唯一记得真相的人。",
    tags: ["黑暗童话", "记忆交易", "悬疑"],
    thumb: V8_THUMBS.pot,
  },
  {
    title: "雨夜证人",
    cat: "悬疑",
    logline: "出租车司机载到自称凶手的乘客，车费是一段还没发生的录音。",
    tags: ["悬疑追踪", "一夜之内", "犯罪"],
    thumb: V8_THUMBS.rain,
  },
  {
    title: "冷宫账本",
    cat: "古装",
    logline: "废后靠一本账本扳倒六宫，账本第一页写着她自己的名字。",
    tags: ["古装权谋", "复仇", "宫斗"],
    thumb: V8_THUMBS.purple,
  },
  {
    title: "熄上霜",
    cat: "古装",
    logline: "高门嫡女魂穿成替嫁弃妇，靠一手绣工在京城重开铺子。",
    tags: ["古装", "经商", "双强"],
    thumb: V8_THUMBS.candle,
  },
  {
    title: "铁甲之心",
    cat: "逆袭",
    logline: "负债退役的机甲车手重返赛场，用一台报废机甲打进决赛。",
    tags: ["都市", "热血", "逆袭"],
    thumb: V8_THUMBS.ball,
  },
  {
    title: "夜航星",
    cat: "奇幻",
    logline: "被行业封杀的兽医接手濒死动物的救助站，却发现自己能听懂它们。",
    tags: ["都市异能", "治愈", "悬疑"],
    thumb: V8_THUMBS.flower,
  },
];

export const V8_SKILLS: readonly { name: string; desc: string }[] = [
  { name: "短剧写作", desc: "三幕结构 · 每集钩子 · 竖屏节奏" },
  { name: "分镜脚本", desc: "景别、运镜、台词时长自动排" },
  { name: "角色一致性", desc: "跨集锁脸、锁服装、锁声线" },
  { name: "平台合规", desc: "按投放市场查敏感词、时长与字幕规范" },
];

/** 原型里三条示例提示词，点 chip 直接替换正文。 */
export const V8_EXAMPLES: readonly string[] = [
  "写一部悬疑追凶短剧：雨夜，出租车司机载到一位自称是凶手的乘客，车费是一段还没发生的录音。20 集，每集 90 秒，电影写实。",
  "写一部古装权谋短剧：废后靠一本账本扳倒六宫，账本第一页写的是她自己的名字。40 集，每集 120 秒，国风工笔。",
  "写一部都市逆袭短剧：外卖员替豪门背了三年黑锅，翻身那天他成了对方最大的债主。20 集，每集 90 秒，都市冷调。",
];

/** 创作参数，弹层应用后回写到摘要条与 spec-chip。 */
export type V8Spec = {
  style: string;
  genres: readonly string[];
  ratio: string;
  res: string;
  fps: number;
  episodes: number;
  episodeSec: number;
  market: string;
  audience: string;
  platform: string;
};

export const V8_DEFAULT_SPEC: V8Spec = {
  style: "电影写实",
  genres: ["逆袭打脸", "都市日常"],
  ratio: "9:16",
  res: "1080P",
  /* H3 的模型时间轴是 24fps，帧网格和音频都按它排；写 30 只会让成片变速。 */
  fps: 24,
  episodes: 20,
  episodeSec: 90,
  market: "中国",
  audience: "女频",
  platform: "红果",
};

/** 摘要条 / chip 的派生文案，照原型的 paint() 计算方式。 */
export function specSummary(spec: V8Spec) {  const genreChip =
    spec.genres.length === 0
      ? "未选"
      : spec.genres.length > 1
        ? `${spec.genres[0]} +${spec.genres.length - 1}`
        : spec.genres[0]!;
  const totalSec = spec.episodes * spec.episodeSec;
  /* 摘要卡按「风格 / 题材 / 规格 / 预估」四段排版，所以给字段名而不是拼好的句子：
     拼成一串再拆，等于让样式去猜文案结构。 */
  const styleItem = V8_STYLES.find((s) => s.name === spec.style);
  return {
    styleChip: spec.style,
    genreChip,
    canvasChip: `${spec.ratio} · ${spec.res}`,
    epsChip: `${spec.episodes} 集 × ${spec.episodeSec}s`,
    styleName: spec.style,
    styleDesc: styleItem?.desc ?? "",
    styleThumb: styleItem?.thumb ?? "",
    genres: spec.genres,
    ratio: spec.ratio,
    res: spec.res,
    fps: spec.fps,
    episodes: spec.episodes,
    episodeSec: spec.episodeSec,
    market: spec.market,
    audience: spec.audience,
    platform: spec.platform,
    estMinutes: Math.round(totalSec / 60),
    shotCount: Math.round(totalSec / 6),
  };
}

/**
 * 斜杠起手式：不是“套模板”，而是把「提示词、参数、下一步」一次说清。
 * need 表示这个起手式缺不了什么材料，缺就先让用户给，而不是点完没反应。
 */
export type V8RecipeNeed = "none" | "script" | "novel" | "reference";

export type V8Recipe = {
  label: string;
  need: V8RecipeNeed;
  /** 点完之后界面怎么回话。 */
  tip: string;
  /** 顺带把参数调到位，省得用户再开四个弹层。 */
  patch?: Partial<V8Spec>;
  /** 写进正文的那句话；`ref` 是用户为复刻/改编提供的参考。 */
  build: (spec: V8Spec, ref: string) => string;
};

export const V8_RECIPES: readonly V8Recipe[] = [
  {
    label: "爆款短剧复刻",
    need: "reference",
    tip: "选一条参考，按它的节奏拆",
    patch: { genres: ["逆袭打脸", "都市日常"], style: "电影写实", audience: "全龄" },
    build: (s, ref) =>
      `按参考「${ref}」复刻节奏与钩子：前 3 秒抛冲突，每 8 秒一个转折，每集结尾留悬念；` +
      `人物、台词、场景全部重写，不搬原片任何一句台词。\n` +
      `${s.episodes} 集 × ${s.episodeSec} 秒，${s.style}，${s.ratio}，投 ${s.platform}。\n` +
      `先给一份「钩子节奏表」：第几秒发生什么，再按它出第 1 集分镜。`,
  },
  {
    label: "剧本医生",
    need: "script",
    tip: "先贴入或拖进要诊断的剧本",
    patch: {},
    build: (s) =>
      `诊断下面这份剧本，按 ${s.platform} 的投放标准给结论：\n` +
      `1. 一句话钩子站不站得住\n` +
      `2. 每集前 5 秒有没有留人\n` +
      `3. 人物动机哪里断了\n` +
      `4. 哪几集该合并、哪一集该拆\n` +
      `5. 合规风险（敏感词、时长、字幕规范）\n` +
      `改法给到分镜级，不要只说“节奏偏慢”。\n\n剧本：\n`,
  },
  {
    label: "创意生成剧本",
    need: "none",
    tip: "已按当前参数写好，⌘↵ 直接开工",
    patch: {},
    build: (s) =>
      `写一部短剧：${s.genres.length === 0 ? "题材待定" : s.genres.join(" · ")}，` +
      `${s.episodes} 集 × ${s.episodeSec} 秒，${s.style}，${s.audience}向，投 ${s.platform}。\n` +
      `开场 3 秒出冲突，每集结尾留钩子，主线一句话能说清。`,
  },
  {
    label: "玄幻仙侠短剧创意",
    need: "none",
    tip: "题材、风格、受众都切好了",
    patch: { genres: ["玄幻仙侣", "穿书逆袭"], style: "国风工笔", audience: "女频" },
    build: (s) =>
      `给 5 个玄幻仙侠短剧创意，每个一句话钩子 + 三幕骨架 + 前 3 秒怎么开场。\n` +
      `${s.episodes} 集 × ${s.episodeSec} 秒，${s.style}，${s.audience}向，投 ${s.platform}。`,
  },
  {
    label: "都市男频短剧创意",
    need: "none",
    tip: "题材、风格、受众都切好了",
    patch: { genres: ["逆袭打脸", "战神归来"], style: "都市冷调", audience: "男频" },
    build: (s) =>
      `给 5 个都市男频短剧创意，每个一句话钩子 + 三幕骨架 + 前 3 秒怎么开场。\n` +
      `${s.episodes} 集 × ${s.episodeSec} 秒，${s.style}，${s.audience}向，投 ${s.platform}。`,
  },
  {
    label: "小说改编",
    need: "novel",
    tip: "先贴入或拖进要改编的小说",
    patch: {},
    build: (s) =>
      `把下面这段小说改成短剧剧本：保留主线与人物关系，砍支线，` +
      `压成 ${s.episodes} 集 × ${s.episodeSec} 秒；每集结尾留钩子，对白口语化。\n` +
      `先给分集大纲，再给第 1 集完整分镜。\n\n小说原文：\n`,
  },
];
