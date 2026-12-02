// 清理宠物图集的背景并剔除占位帧。
// 用法：node scripts/pet-atlas-cut.mjs <源图集.png> [输出.png]
// 图集是 Codex 规格（8 列，每格 192x208）；webp 源图可先用 Electron 的 canvas 转成 png 再跑。
//
// 原图背景是纯蓝渐变 #000080 -> #000000（红绿通道恒为 0），角色最暗处也带红绿分量。
// 判据 R<=8 && G<=8 只作用于「与格子边缘连通」的背景，避免把角色内部描边掏空；
// 再把实测属于占位图的低占比格整格清空，作为帧数的双保险。
import fs from "node:fs";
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
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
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

const src = process.argv[2];
const out = process.argv[3] ?? src;

const img = decodePng(src);
console.log(`loaded ${img.width}x${img.height} channels=${img.channels}`);

let rgba;
if (img.channels === 4) {
  rgba = Buffer.from(img.px);
} else {
  rgba = Buffer.alloc(img.width * img.height * 4);
  for (let i = 0, j = 0; i < img.px.length; i += 3, j += 4) {
    rgba[j] = img.px[i];
    rgba[j + 1] = img.px[i + 1];
    rgba[j + 2] = img.px[i + 2];
    rgba[j + 3] = 255;
  }
}

const W = img.width, H = img.height;
const CW = 192, CH = 208;
const rows = Math.floor(H / CH);
const cols = Math.floor(W / CW);

// 每格的有效像素占比（用于识别占位图格子）。
const share = [];
for (let r = 0; r < rows; r++) {
  const row = new Float64Array(cols);
  let rowMax = 0;
  for (let c = 0; c < cols; c++) {
    let n = 0;
    for (let y = r * CH; y < (r + 1) * CH; y++) {
      let idx = (y * W + c * CW) * 4 + 3;
      for (let x = 0; x < CW; x++, idx += 4) if (rgba[idx] !== 0) n++;
    }
    row[c] = n / (CW * CH);
    if (row[c] > rowMax) rowMax = row[c];
  }
  share.push({ row, rowMax });
}

const visited = new Uint8Array(W * H);
const stack = new Int32Array(CW * CH + 8);

function isBg(pixelIndex) {
  const i = pixelIndex * 4;
  return rgba[i] <= 8 && rgba[i + 1] <= 8;
}

let cleared = 0;
for (let r = 0; r < rows; r++) {
  for (let c = 0; c < cols; c++) {
    const ox = c * CW, oy = r * CH;
    let sp = 0;

    const push = (lx, ly) => {
      if (lx < 0 || ly < 0 || lx >= CW || ly >= CH) return;
      const p = (oy + ly) * W + (ox + lx);
      if (visited[p] || !isBg(p)) return;
      visited[p] = 1;
      stack[sp++] = p;
    };

    for (let x = 0; x < CW; x++) { push(x, 0); push(x, CH - 1); }
    for (let y = 1; y < CH - 1; y++) { push(0, y); push(CW - 1, y); }

    while (sp > 0) {
      const p = stack[--sp];
      rgba[p * 4 + 3] = 0;
      cleared++;
      const lx = (p % W) - ox;
      const ly = Math.floor(p / W) - oy;
      push(lx - 1, ly);
      push(lx + 1, ly);
      push(lx, ly - 1);
      push(lx, ly + 1);
    }
  }
}
console.log(`background pixels cleared: ${cleared}`);

let wiped = 0;
for (let r = 0; r < rows; r++) {
  const { row, rowMax } = share[r];
  let line = `row${String(r).padStart(2, "0")}:`;
  for (let c = 0; c < cols; c++) {
    if (row[c] < rowMax * 0.4) {
      for (let y = r * CH; y < (r + 1) * CH; y++) {
        let idx = (y * W + c * CW) * 4 + 3;
        for (let x = 0; x < CW; x++, idx += 4) rgba[idx] = 0;
      }
      line += "   X ";
      wiped++;
    } else {
      line += (100 * row[c]).toFixed(1).padStart(5) + " ";
    }
  }
  console.log(line);
}
console.log(`placeholder cells wiped: ${wiped}`);

fs.writeFileSync(out, encodePng(W, H, rgba));
console.log(`saved ${fs.statSync(out).size} bytes -> ${out}`);
