// 从图集里裁出指定行、每行取首/中/末三帧拼成对照图，用来核对每行到底是什么动作。
// 用法：node scripts/pet-atlas-inspect.mjs <图集.png> <输出.png> [行号逗号分隔]
// 注意：内部写死了 8 列 / 192x208 / 11 行的行帧数表，换图集规格时要一起改。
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

const SRC = process.argv[2];
const OUT = process.argv[3];
const rowList = (process.argv[4] ?? "3,4,5,6,7,8,9,10").split(",").map(Number);
const FRAMES = [6, 8, 8, 4, 5, 8, 6, 6, 6, 8, 8];
const CW = 192, CH = 208;
const img = decodePng(SRC);
if (img.width !== CW * 8) throw new Error(`unexpected width ${img.width}`);

const COLS = 3;
const W = CW * COLS;
const H = CH * rowList.length;
const dst = Buffer.alloc(W * H * 4);
/* 浅灰底：原图是透明背景，直接拼出来在深色查看器里看不见轮廓。 */
for (let i = 0; i < W * H; i++) {
  dst[i * 4] = 236;
  dst[i * 4 + 1] = 236;
  dst[i * 4 + 2] = 240;
  dst[i * 4 + 3] = 255;
}

rowList.forEach((row, ry) => {
  const count = FRAMES[row];
  const picks = [0, Math.floor(count / 2), count - 1];
  picks.forEach((f, cx) => {
    for (let y = 0; y < CH; y++) {
      for (let x = 0; x < CW; x++) {
        const si = ((row * CH + y) * img.width + (f * CW + x)) * 4;
        const di = ((ry * CH + y) * W + (cx * CW + x)) * 4;
        const sa = img.px[si + 3] / 255;
        if (sa <= 0) continue;
        for (let c = 0; c < 3; c++) {
          dst[di + c] = Math.round(img.px[si + c] * sa + dst[di + c] * (1 - sa));
        }
        dst[di + 3] = 255;
      }
    }
  });
  console.log(`row ${row}: frames=${count} picks=[${picks.join(",")}]`);
});

fs.writeFileSync(OUT, encodePng(W, H, dst));
console.log(`out ${OUT} ${W}x${H}`);
