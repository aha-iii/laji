/**
 * 把上游 codex-deepseek-pet 的大图集（4 列 × 512px 格，2048×4096）压成我们可直接用的动作表。
 *
 * 上游单文件 ~8 MB，26 个文件近 200 MB，不能进仓库。这里做三件事：
 *   1. 用 alpha 包围盒识别真实帧，占位格直接丢掉（上游图集里普遍一半是空位）；
 *   2. **按整个动作的并集包围盒**裁切，而不是逐帧各自裁 —— 逐帧裁会让角色在帧间
 *      上下左右抖，因为每帧的肢体伸出量不同；
 *   3. 预乘 alpha 的 box filter 缩小，再按「水平居中、底部对齐」贴进目标格，
 *      保证脚底锚点不漂。
 *
 * 用法：node scripts/pet-v1-pack.mjs [源目录]
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function decodePng(file) {
  const buf = fs.readFileSync(file);
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error(`unsupported bitDepth ${bitDepth}`);
  if (interlace !== 0) throw new Error("interlaced png unsupported");
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : -1;
  if (channels < 0) throw new Error(`unsupported colorType ${colorType}`);

  const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: 1 << 30 });
  const stride = width * channels;
  const px = Buffer.alloc(stride * height);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const ft = raw[pos++];
    const line = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = px.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= channels ? prev[i - channels] : 0;
      let v = line[i];
      if (ft === 1) v = (v + a) & 0xff;
      else if (ft === 2) v = (v + b) & 0xff;
      else if (ft === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (ft === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        v = (v + pr) & 0xff;
      } else if (ft !== 0) throw new Error(`bad filter ${ft}`);
      cur[i] = v;
    }
  }
  return { width, height, channels, px };
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 单格 alpha 包围盒。alpha>24 才算实体，避免半透明描边把框撑到整格。 */
function cellBox(img, ox, oy, cw, ch) {
  const { px, width, channels } = img;
  let minX = cw, minY = ch, maxX = -1, maxY = -1, count = 0;
  for (let y = 0; y < ch; y++) {
    const row = (oy + y) * width;
    for (let x = 0; x < cw; x++) {
      const a = px[(row + ox + x) * channels + 3];
      if (a > 24) {
        count++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return { empty: true, count: 0 };
  return { empty: false, count, x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/** 从 crop 区域取一块，预乘 alpha 后 box filter 到 dw×dh，再还原非预乘。 */
function resample(img, crop, dw, dh) {
  const { px, width, channels } = img;
  const out = Buffer.alloc(dw * dh * 4);
  const sx = crop.w / dw;
  const sy = crop.h / dh;
  for (let dy = 0; dy < dh; dy++) {
    const y0 = crop.y + Math.floor(dy * sy);
    const y1 = Math.max(y0 + 1, crop.y + Math.floor((dy + 1) * sy));
    for (let dx = 0; dx < dw; dx++) {
      const x0 = crop.x + Math.floor(dx * sx);
      const x1 = Math.max(x0 + 1, crop.x + Math.floor((dx + 1) * sx));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let y = y0; y < y1 && y < img.height; y++) {
        const row = y * width;
        for (let x = x0; x < x1 && x < width; x++) {
          const i = (row + x) * channels;
          const av = channels === 4 ? px[i + 3] / 255 : 1;
          r += px[i] * av;
          g += px[i + 1] * av;
          b += px[i + 2] * av;
          a += av;
          n++;
        }
      }
      const o = (dy * dw + dx) * 4;
      if (n === 0 || a === 0) continue;
      const alpha = a / n;
      out[o] = Math.round(r / a);
      out[o + 1] = Math.round(g / a);
      out[o + 2] = Math.round(b / a);
      out[o + 3] = Math.round(alpha * 255);
    }
  }
  return out;
}

/** 一帧：从该帧自己的格子位置取出并集裁切块，水平居中、底部对齐贴进 TW×TH。 */
function frameToCell(img, crop, col, row, TW, TH, scale) {
  const rw = Math.max(1, Math.round(crop.w * scale));
  const rh = Math.max(1, Math.round(crop.h * scale));
  /* crop 是单格坐标系里的并集矩形，必须叠上本帧的格子偏移，
     否则每一帧都会重复读第 0 格——动作表全变静态图。 */
  const abs = { x: col * CELL + crop.x, y: row * CELL + crop.y, w: crop.w, h: crop.h };
  const body = resample(img, abs, rw, rh);
  const cell = Buffer.alloc(TW * TH * 4);
  const ox = Math.floor((TW - rw) / 2);
  const oy = TH - rh;
  for (let y = 0; y < rh; y++) {
    body.copy(cell, ((oy + y) * TW + ox) * 4, y * rw * 4, (y + 1) * rw * 4);
  }
  return cell;
}

const JOBS = [
  { act: "wave", file: "dense-wave.png" },
  { act: "eat", file: "dense-eat.png" },
  { act: "dance", file: "dense-dance.png" },
  { act: "sleep", file: "dense-sleep.png" },
  { act: "jump", file: "dense-jump.png" },
  { act: "sneak", file: "dense-sneak.png" },
  { act: "idle", file: "dense-idle.png" },
  { act: "walk", file: "inbetween-walk.png" },
  { act: "turn", file: "motion-turn.png" },
];

const CELL = 512;
const COLS = 4;
/* 显示尺寸 72×78，144×128 已接近 2 倍图；再大只是给缩放留余量，体积换不来肉眼收益。 */
const TH = 128;
/** 32 帧的序列里已含补帧，单帧停留比上游 16 帧版本短一半。 */
const MS = 45;

const srcDir = process.argv[2] ?? path.join(process.cwd(), ".laji/scratch/20261028-upstream/whale");
const outDir = path.join(process.cwd(), "apps/laji-agent/src/renderer/assets/pets");

/** 读出真实帧数、并集裁切框。占位格（alpha 近 0）不能算帧，否则一动就闪空格。 */
function analyze(job) {
  const file = path.join(srcDir, job.file);
  if (!fs.existsSync(file)) return null;
  const img = decodePng(file);
  const rows = img.height / CELL;
  if (!Number.isInteger(rows)) throw new Error(`${job.file}: height ${img.height} not a multiple of ${CELL}`);
  const boxes = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < COLS; c++) boxes.push(cellBox(img, c * CELL, r * CELL, CELL, CELL));
  }
  const solid = (b) => b && !b.empty && b.count > 600 && b.w > 16 && b.h > 16;
  let n = 0;
  while (n < boxes.length && solid(boxes[n])) n++;
  if (!n) return null;
  const kept = boxes.slice(0, n);
  const minX = Math.min(...kept.map((b) => b.x));
  const minY = Math.min(...kept.map((b) => b.y));
  const crop = {
    x: minX,
    y: minY,
    w: Math.max(...kept.map((b) => b.x + b.w)) - minX,
    h: Math.max(...kept.map((b) => b.y + b.h)) - minY,
  };
  return { job, file, n, crop, pct: kept.map((b) => ((b.count / (CELL * CELL)) * 100).toFixed(1)) };
}

const plans = JOBS.map(analyze).filter(Boolean);
for (const job of JOBS) {
  if (!plans.some((p) => p.job.act === job.act)) console.log(`${job.act}: skipped (missing or empty)`);
}

/* 缩放必须全动作统一：按高度对齐，宽度留够最宽的姿势（趴着偷吃、跳起张手）。
   逐动作各算 scale 会让切动作时角色忽大忽小。 */
const maxH = Math.max(...plans.map((p) => p.crop.h));
const maxW = Math.max(...plans.map((p) => p.crop.w));
const scale = TH / maxH;
const TW = Math.ceil((maxW * scale) / 4) * 4;
console.log(`global scale=${scale.toFixed(4)}  cell=${TW}x${TH}  maxCrop=${maxW}x${maxH}\n`);

const summary = [];
for (const plan of plans) {
  const img = decodePng(plan.file);
  const outRows = Math.ceil(plan.n / COLS);
  const W = COLS * TW;
  const H = outRows * TH;
  const sheet = Buffer.alloc(W * H * 4);
  for (let i = 0; i < plan.n; i++) {
    const col = i % COLS;
    const row = Math.floor(i / COLS);
    const cell = frameToCell(img, plan.crop, col, row, TW, TH, scale);
    for (let y = 0; y < TH; y++) {
      cell.copy(sheet, ((row * TH + y) * W + col * TW) * 4, y * TW * 4, (y + 1) * TW * 4);
    }
  }
  const outName = `v1-${plan.job.act}.png`;
  const outPath = path.join(outDir, outName);
  fs.writeFileSync(outPath, encodePng(W, H, sheet));
  const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
  summary.push({ act: plan.job.act, file: outName, frames: plan.n, cols: COLS, cellW: TW, cellH: TH, rows: outRows, ms: MS, kb });
  console.log(
    `${plan.job.act.padEnd(6)} frames=${String(plan.n).padStart(3)} rows=${outRows}  crop=${plan.crop.w}x${plan.crop.h}  ${kb} kB  alpha%=${plan.pct.slice(0, 5).join(",")}`,
  );
}

console.log("\n" + JSON.stringify(summary));
