// 把「只有静态姿态」的桌宠素材打包成 PetLayer 能播的图集。
// 用法：node scripts/pet-static-to-atlas.mjs <素材目录> <输出.png>
//
// RYANFFY/deepseek-dafeiyu-pet 的 sprites 只有 正面 / 侧面 / 背面 三个姿态，
// 各自再有 187 / 238 / 306 三个尺寸副本（后缀是像素高度，不是旋转角度），
// 没有任何动作帧。这里用亚像素偏移造出「漂浮呼吸」和「蹦跶行走」两组 4 帧循环。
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
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error(`unsupported bitDepth ${bitDepth}`);
  if (interlace !== 0) throw new Error("interlaced png unsupported");
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : -1;
  if (channels < 0) throw new Error(`unsupported colorType ${colorType}`);

  const raw = zlib.inflateSync(Buffer.concat(idat));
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

/* 双线性采样。按预乘 alpha 插值，否则透明区的 RGB=0 会在边缘渗出黑边。 */
function bilinear(src, x, y) {
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  let r = 0, g = 0, b = 0, a = 0;
  for (let j = 0; j < 2; j++) {
    for (let i = 0; i < 2; i++) {
      const w = (i ? fx : 1 - fx) * (j ? fy : 1 - fy);
      if (w <= 0) continue;
      const xi = Math.min(src.width - 1, Math.max(0, x0 + i));
      const yi = Math.min(src.height - 1, Math.max(0, y0 + j));
      const si = (yi * src.width + xi) * src.channels;
      const sa = src.channels === 4 ? src.px[si + 3] / 255 : 1;
      const wa = w * sa;
      r += src.px[si] * wa;
      g += src.px[si + 1] * wa;
      b += src.px[si + 2] * wa;
      a += wa;
    }
  }
  if (a <= 0) return null;
  return [r / a, g / a, b / a, a * 255];
}

/* 把 src 缩放到指定高度后 over 合成到 (ox, oy)。flip 时水平镜像。 */
function blit(dst, dstW, dstH, src, ox, oy, scale, flip) {
  const dw = Math.max(1, Math.round(src.width * scale));
  const dh = Math.max(1, Math.round(src.height * scale));
  for (let y = 0; y < dh; y++) {
    const sy = (y + 0.5) / scale - 0.5;
    for (let x = 0; x < dw; x++) {
      let sx = (x + 0.5) / scale - 0.5;
      if (flip) sx = src.width - 1 - sx;
      const px = bilinear(src, sx, sy);
      if (!px) continue;
      const dx = ox + x, dy = oy + y;
      if (dx < 0 || dy < 0 || dx >= dstW || dy >= dstH) continue;
      const di = (dy * dstW + dx) * 4;
      const sa = px[3] / 255;
      const da = dst[di + 3] / 255;
      const outA = sa + da * (1 - sa);
      if (outA <= 0) continue;
      for (let c = 0; c < 3; c++) {
        dst[di + c] = Math.round((px[c] * sa + dst[di + c] * da * (1 - sa)) / outA);
      }
      dst[di + 3] = Math.round(outA * 255);
    }
  }
}

const SRC_DIR = process.argv[2];
const OUT = process.argv[3];
if (!SRC_DIR || !OUT) {
  console.error("usage: node scripts/pet-static-to-atlas.mjs <srcDir> <out.png>");
  process.exit(1);
}

const CW = 192, CH = 208, COLS = 4;
const ART_H = 192; // 留 16px 上下余量给偏移，不裁到呆毛
const BASE_Y = Math.round((CH - ART_H) / 2);

const front = decodePng(path.join(SRC_DIR, "front.png"));
const side = decodePng(path.join(SRC_DIR, "side306.png"));

/* 只采两次样：站立（正面）和行走（侧面朝左）。朝右那行由朝左那行整像素镜像得到——
   重新采样源图会因为半个像素的取整差异 + 双线性插值得不到严格对称。 */
const ROWS = [
  { name: "idle", src: front, ys: [0, -2, -3, -2] },
  { name: "left", src: side, ys: [0, -5, -7, -5] },
];
const ROW_COUNT = 3;

const W = CW * COLS;
const H = CH * ROW_COUNT;
const dst = Buffer.alloc(W * H * 4);

for (let r = 0; r < ROWS.length; r++) {
  const row = ROWS[r];
  const scale = ART_H / row.src.height;
  const w = Math.round(row.src.width * scale);
  const ox = Math.round((CW - w) / 2);
  for (let f = 0; f < COLS; f++) {
    const cellX = f * CW;
    const oy = BASE_Y + row.ys[f];
    /* blit 用的目标偏移要带上格子原点：这里临时切一块参考坐标系不划算，
       直接把 ox/oy 加上格子偏移传给一个以整图为 dst 的调用。 */
    blit(dst, W, H, row.src, cellX + ox, r * CH + oy, scale, false);
  }
  console.log(`row ${r} ${row.name}: src ${row.src.width}x${row.src.height} -> ${w}x${ART_H} @x${ox}`);
}

/* row2 = row1 的格内水平镜像，纯整数像素拷贝。 */
for (let f = 0; f < COLS; f++) {
  for (let y = 0; y < CH; y++) {
    for (let x = 0; x < CW; x++) {
      const si = ((1 * CH + y) * W + (f * CW + (CW - 1 - x))) * 4;
      const di = ((2 * CH + y) * W + (f * CW + x)) * 4;
      dst[di] = dst[si];
      dst[di + 1] = dst[si + 1];
      dst[di + 2] = dst[si + 2];
      dst[di + 3] = dst[si + 3];
    }
  }
}

fs.writeFileSync(OUT, encodePng(W, H, dst));

/* 每格的非透明占比，用来确认四帧都真的有内容、没有空格。 */
const shares = [];
for (let r = 0; r < ROW_COUNT; r++) {
  const line = [];
  for (let f = 0; f < COLS; f++) {
    let hit = 0;
    for (let y = 0; y < CH; y++) {
      for (let x = 0; x < CW; x++) {
        const di = ((r * CH + y) * W + (f * CW + x)) * 4;
        if (dst[di + 3] > 8) hit++;
      }
    }
    line.push(((hit / (CW * CH)) * 100).toFixed(1) + "%");
  }
  shares.push(`row${r}: ${line.join(" ")}`);
}
console.log(`out ${OUT} ${W}x${H} ${(fs.statSync(OUT).size / 1024).toFixed(1)} kB`);
console.log(shares.join("\n"));

/* 右行必须是左行的水平镜像。镜像参数写反时画面会“两行都朝同一边”，
   而缩略图上看不出来，所以这里做像素级比对。 */
let diff = 0;
for (let y = 0; y < CH; y++) {
  for (let x = 0; x < CW; x++) {
    const a = ((1 * CH + y) * W + x) * 4;
    const b = ((2 * CH + y) * W + (CW - 1 - x)) * 4;
    for (let c = 0; c < 4; c++) {
      if (Math.abs(dst[a + c] - dst[b + c]) > 0) { diff++; break; }
    }
  }
}
console.log(`mirror check row1 vs mirrored row2: ${diff} / ${CW * CH} px differ`);
