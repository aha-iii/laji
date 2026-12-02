/**
 * 鍒ゆ柇鍔ㄤ綔鍥鹃泦鑷韩鏄惁"鎶芥悙"锛氶€愬抚绠楃浉閭诲抚宸紓銆? *
 * 渚濇嵁锛? *   - 骞虫粦鍔ㄤ綔 鈫?鐩搁偦甯у樊寮傛槸涓€鏉′綆鑰屽钩绋崇殑鏇茬嚎锛? *   - 甯у簭閿欎贡锛堝 A鈫扖鈫払锛?鈫?宸紓鏇茬嚎涓婂嚭鐜板皷宄帮紝涓?diff(i,i+2) 鍙嶈€屾瘮 diff(i,i+1) 灏忥紱
 *   - 甯ч棿浣嶇疆璺冲姩锛堝苟闆嗚鍒囧嚭閿欙級 鈫?宸紓鎸佺画鍋忓ぇ涓旀棤瑙勫緥銆? */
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
  if (bitDepth !== 8) throw new Error(`bitDepth ${bitDepth}`);
  const channels = colorType === 6 ? 4 : 3;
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
      } else if (ft !== 0) throw new Error(`filter ${ft}`);
      cur[i] = v;
    }
  }
  return { width, height, channels, px };
}

const CW = 144;
const CH = 128;
const COLS = 4;
const dir = path.join(process.cwd(), "apps/laji-agent/src/renderer/assets/pets");

function framePixels(img, index) {
  const ox = (index % COLS) * CW;
  const oy = Math.floor(index / COLS) * CH;
  return { ox, oy };
}

function diff(img, i, j) {
  const a = framePixels(img, i);
  const b = framePixels(img, j);
  let sum = 0;
  let n = 0;
  for (let y = 0; y < CH; y++) {
    const ra = (a.oy + y) * img.width;
    const rb = (b.oy + y) * img.width;
    for (let x = 0; x < CW; x++) {
      const ia = (ra + a.ox + x) * img.channels;
      const ib = (rb + b.ox + x) * img.channels;
      const aa = img.channels === 4 ? img.px[ia + 3] : 255;
      const ab = img.channels === 4 ? img.px[ib + 3] : 255;
      if (aa < 8 && ab < 8) continue;
      let d = Math.abs(aa - ab) * 2;
      if (aa >= 8 || ab >= 8) {
        d += Math.abs(img.px[ia] - img.px[ib]);
        d += Math.abs(img.px[ia + 1] - img.px[ib + 1]);
        d += Math.abs(img.px[ia + 2] - img.px[ib + 2]);
      }
      sum += d;
      n++;
    }
  }
  return n ? sum / n / 5 : 0;
}

for (const f of fs.readdirSync(dir).filter((x) => /^v1-.*\.png$/.test(x)).sort()) {
  const img = decodePng(path.join(dir, f));
  const frames = (img.width / CW) * (img.height / CH);
    const seq = [];
    for (let i = 0; i < frames; i++) seq.push(diff(img, i, (i + 1) % frames));
    const prev = seq.slice(0, frames - 1);
    const mean = prev.reduce((a, b) => a + b, 0) / prev.length;
    const wrap = seq[frames - 1];
    console.log(`${f.padEnd(14)} 接缝=${wrap.toFixed(1)}  相邻均值=${mean.toFixed(1)}  比值=${(wrap / mean).toFixed(2)}  ${wrap / mean > 1.3 ? "<== 循环会明显跳" : ""}`);
    continue;
}

