/**
 * 创造模式的展示用格式化。侧栏的最近会话与舞台的产物网格共用同一套说法，
 * 两处各写一份时间文案迟早会说出两个时间。
 */

/** 最近会话的时间：刚发生的说「3 分钟前」，久的退回日期。 */
export function whenText(ms: number | undefined): string {
  if (ms === undefined) return "";
  const delta = Date.now() - ms;
  if (!Number.isFinite(delta) || delta < 0) return "";
  const min = Math.floor(delta / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  return new Date(ms).toLocaleDateString();
}

/** 产物卡片的标题：提示词首行，过长就截断（卡片只有一行位置）。 */
export function firstLine(text: string, max = 32): string {
  const line = text.trim().split(/\r?\n/, 1)[0] ?? "";
  if (line === "") return "未命名会话";
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/**
 * 一镜的秒数。老数据、外部导入、Agent 直接写库都可能把 dur 写成 0 或
 * 干脆没有，各处直接相加就会得到「103 镜 · 合计 0s」这种自相矛盾的数。
 * 默认按 5 秒算，与 addShot 的默认一致。
 *
 * 视图层的 DramaShot 把 dur 带着单位存成「4s」，直接 Number() 得到 NaN 会
 * 悄悄退回 5 秒，整集时长就成了「镜数 × 5」。这里把单位剥掉再读。
 */
export function shotSec(dur: unknown): number {
  const n = typeof dur === "string" ? Number.parseFloat(dur) : Number(dur);
  return Number.isFinite(n) && n > 0 ? n : 5;
}

/**
 * 卡片上的画面描述。brief 开头的「场 1 外景·婚礼会场门口·傍晚，」是给生成模型看场次用的；
 * 卡片第一行已经写了场次，这里剥掉重复那一截，否则一张卡上场次出现两遗。
 */
export function briefTail(brief: string): string {
  // 叙述镜是「场 1 …·傍晚，动作」，台词镜是「场 1 …·门口 · 胖虎（回头吼）说话」。
  // 场次内部的间隔用不带空格的 ·，两种写法的分隔靠「，」或「空格 · 空格」区分。
  const tail = brief.replace(/^场\s*\d+\s+.*?(?:[，。；]|\s·\s)\s*/, "").trim();
  return tail === "" ? brief : tail;
}

export const RUN_LABEL: Record<string, string> = {
  created: "排队",
  executing: "在跑",
  awaiting: "等你",
  completed: "完成",
  failed: "失败",
  cancelled: "取消",
  unknown: "未知",
};
