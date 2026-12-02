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

export const RUN_LABEL: Record<string, string> = {
  created: "排队",
  executing: "在跑",
  awaiting: "等你",
  completed: "完成",
  failed: "失败",
  cancelled: "取消",
  unknown: "未知",
};
