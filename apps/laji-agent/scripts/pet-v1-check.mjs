/**
 * 校验 v1 动作表：逐格算内容包围盒，报告帧间抖动。
 *
 * 关注三件事：
 *   bottom —— 应贴格子底（底部对齐的锚点），个别帧抬脚属真实动作；
 *   cx     —— 水平中心，相邻帧跳变超过格子宽 5% 就是要修的重心漂移；
 *   h      —— 内容高度，动作中途忽然大幅缩小说明混进了占位格。
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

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

const dir = path.join(process.cwd(), "apps/laji-agent/src/renderer/assets/pets");
const files = fs.readdirSync(dir).filter((f) => /^v1-.*\.png$/.test(f)).sort();
const cellH = Number(process.argv[2] ?? 128);

for (const f of files) {
  const img = decodePng(path.join(dir, f));
  const cols = 4;
  const cw = img.width / cols;
  const ch = cellH;
  const rows = img.height / ch;
  const frames = cols * rows;
  const box = [];
  for (let i = 0; i < frames; i++) {
    const ox = (i % cols) * cw;
    const oy = Math.floor(i / cols) * ch;
    let minX = cw, maxX = -1, minY = ch, maxY = -1, count = 0;
    for (let y = 0; y < ch; y++) {
      const row = (oy + y) * img.width;
      for (let x = 0; x < cw; x++) {
        if (img.px[(row + ox + x) * img.channels + 3] > 24) {
          count++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    box.push(maxX < 0 ? null : { cx: (minX + maxX) / 2, bottom: maxY, h: maxY - minY + 1, count });
  }
  const live = box.filter(Boolean);
  let maxJump = 0;
  for (let i = 1; i < box.length; i++) {
    if (box[i] && box[i - 1]) maxJump = Math.max(maxJump, Math.abs(box[i].cx - box[i - 1].cx));
  }
  const bots = live.map((b) => b.bottom);
  const hs = live.map((b) => b.h);
  const emp = box.length - live.length;
  console.log(
    `${f.padEnd(14)} ${img.width}x${img.height} frames=${frames}  ` +
      `cx跳变max=${maxJump.toFixed(1)}px(${((maxJump / cw) * 100).toFixed(1)}%)  ` +
      `bottom=${Math.min(...bots)}~${Math.max(...bots)}/${ch - 1}  h=${Math.min(...hs)}~${Math.max(...hs)}  ` +
      `空格=${emp}`,
  );
}
