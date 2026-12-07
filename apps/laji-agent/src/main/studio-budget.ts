/**
 * 本地出片的显存预算。
 *
 * 本机引擎每次拒单都会老实报数（`needs ~35.8 GB but 25.5 GB is available`），
 * 但那是花了十几秒才拿到的答案——一镜撞一次、一镜撞一次，用户看到的就是「失败」。
 * 这里用引擎自己的口径反推一个先验：发请求之前就能算出这单要多少显存，
 * 装不下就直接换一个装得下的画布。
 *
 * 口径来自四个实测点（见 docs/本地视频生成优化方案.md §6.1）：
 *   1280x736 x 124 → 34454 rows；1728x736 x 124 → 47610 rows
 *   1120x480 x 243 → 38919 rows（拟合值，实际报 51.6 GB）
 *   832x480  x  73 → 实测成功，108 秒
 * 拟合残差 ≤ 3%，所以余量只留 8%。
 */

/** 序列行数系数：rows ≈ 系数 × 帧数 × (w/32) × (h/32)。两组样本反算都是 0.302~0.309。 */
const ROW_RATIO = 0.305;

/** 每行显存的字节口径（MB）。turbo 档不挂 attention cache，用的是小口径。 */
const MB_PER_ROW = 0.386;
/** 挂 attention cache 的配方（慢档）每行要贵一倍多。 */
const MB_PER_ROW_CACHED = 0.898;

/** DiT 本身 + 常驻权重的固定开销：两个样本报 16.6 / 17.4，取大的。 */
const DIT_GB = 17.4;

/** 预算留的余量：可用显存本身在 25~41 GB 之间波动，留一点不吃亏。 */
const SAFETY = 1.08;

export type VideoEstimate = {
  /** 预测总需求（GB，已含余量）。 */
  gb: number;
  /** 序列行数，和引擎的报错口径一致，方便对账。 */
  rows: number;
};

/**
 * 一单视频要多少显存。
 *
 * `cached` 是给以后慢档留的口子：turbo 档关 attention cache，按小口径算。
 */
export function estimateVideoGb(input: {
  width: number;
  height: number;
  frames: number;
  cached?: boolean;
}): VideoEstimate {
  const cols = Math.max(1, Math.ceil(input.width / 32));
  const rowsOfGrid = Math.max(1, Math.ceil(input.height / 32));
  const frames = Math.max(1, Math.trunc(input.frames));
  const rows = Math.round(ROW_RATIO * frames * cols * rowsOfGrid);
  const perRow = input.cached === true ? MB_PER_ROW_CACHED : MB_PER_ROW;
  const gb = (DIT_GB + (rows * perRow) / 1024) * SAFETY;
  return { gb: Math.round(gb * 10) / 10, rows };
}

/** 一单出图要多少显存：图没有序列维，只跟像素数走。 */
export function estimateImageGb(input: { width: number; height: number }): number {
  const mp = (input.width * input.height) / 1_000_000;
  // 出图模型比出片模型轻得多：1MP 大约 8 GB 起步，再多按像素线性加。
  return Math.round((6 + mp * 2.2) * 10) / 10;
}

/** 报错原文里的「but 25.5 GB is available」。抽不出来就返回 null，调用方别瞎猜。 */
export function readAvailableGb(text: string): number | null {
  const m = /but\s+([\d.]+)\s*GB\s+is\s+available/i.exec(text);
  if (m?.[1] === undefined) return null;
  const n = Number.parseFloat(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 报错原文里的「needs ~35.8 GB」。 */
export function readNeededGb(text: string): number | null {
  const m = /needs\s+~?\s*([\d.]+)\s*GB/i.exec(text);
  if (m?.[1] === undefined) return null;
  const n = Number.parseFloat(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/* ── 上次实测到的可用显存 ───────────────────────────────────
 * 服务端只会在拒单时告诉我们还剩多少，所以这是一个「越用越准」的值：
 * 没拒过单就用保守默认，拒过一次就按实报的写回，下一镜直接受益。
 */

let lastAvailableGb: number | null = null;

/** 服务端说装不下时把实报的可用量记下来（只认比上次小的，避免一次抖动把预算抬回去）。 */
export function noteAvailableGb(gb: number | null): void {
  if (gb === null || gb <= 0) return;
  lastAvailableGb = lastAvailableGb === null ? gb : Math.min(lastAvailableGb, gb);
}

export function availableGb(fallback = 25): number {
  return lastAvailableGb ?? fallback;
}

/**
 * 直接定一个可用显存。
 *
 * 两个用处：主进程以后可以拿系统显存探测值先写进来，别从最保守的默认值起步；
 * 测试里则用来把「机器还剩多少显存」这个外部条件给定下来，不然同一份用例
 * 在别人 64 GB 的机器上跑出来是另一套画布。
 */
export function setAvailableGb(gb: number | null): void {
  lastAvailableGb = gb !== null && gb > 0 ? gb : null;
}

export function forgetAvailableGb(): void {
  lastAvailableGb = null;
}

export type Canvas = {
  /** 分辨率档位（调用方自己的枚举值）。 */
  resolution: string;
  width: number;
  height: number;
  frames: number;
  gb: number;
};

/**
 * 从「想跑的」往「跑得动的」退，返回第一个装得下的。
 *
 * `candidates` 必须按优先级从高到低排（调用方生成，通常是从原分辨率
 * 逐档降、同档内逐档减帧）。一个都不装得下就返回 null——调用方应该直接
 * 报错，而不是把请求发出去换一个 400。
 */
export function fitCanvas(
  candidates: readonly { resolution: string; width: number; height: number; frames: number }[],
  budgetGb: number = availableGb(),
): Canvas | null {
  for (const c of candidates) {
    const est = estimateVideoGb({ width: c.width, height: c.height, frames: c.frames });
    if (est.gb <= budgetGb) return { ...c, gb: est.gb };
  }
  return null;
}
