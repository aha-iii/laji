// Generates the packaging icons from assets/agent-corex-logo.svg with
// @resvg/resvg-js, so no binary asset is checked in:
//
//   build/icon.png   1024x1024, source for the macOS .icns and the Linux icons
//   build/icon.ico   16/24/32/48/64/128/256 px, required by NSIS, the MSI and
//                    the Windows shell (taskbar, Explorer, Add/Remove Programs)
//
// The .ico stores PNG-compressed images, which Windows has supported since Vista
// and every supported Electron target reads.
import { Resvg } from "@resvg/resvg-js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const svgPath = resolve(here, "../assets/agent-corex-logo.svg");
const pngOut = resolve(here, "../build/icon.png");
const icoOut = resolve(here, "../build/icon.ico");
const SIZE = 1024;
/** Sizes Windows picks from: 16/32 for lists and the taskbar, 256 for the large Explorer view. */
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

const svg = readFileSync(svgPath, "utf8");

function render(size) {
  return new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng();
}

/**
 * ICONDIR + ICONDIRENTRY per image, then the PNG payloads.
 * A 256 px image is encoded as width/height 0, per the format.
 */
function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);

  const ENTRY_BYTES = 16;
  let offset = header.length + images.length * ENTRY_BYTES;
  const entries = [];
  for (const { size, data } of images) {
    const entry = Buffer.alloc(ENTRY_BYTES);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2); // palette size: none (true colour)
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // colour planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += data.length;
  }
  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

mkdirSync(dirname(pngOut), { recursive: true });

const png = render(SIZE);
writeFileSync(pngOut, png);
console.log(`wrote ${pngOut} (${png.length} bytes, ${SIZE}x${SIZE})`);

const ico = buildIco(ICO_SIZES.map((size) => ({ size, data: render(size) })));
writeFileSync(icoOut, ico);
console.log(`wrote ${icoOut} (${ico.length} bytes, sizes ${ICO_SIZES.join("/")})`);

// @resvg/resvg-js can trip libuv UV_HANDLE_CLOSING on Windows during normal unwind.
if (process.platform === "win32") process.exit(0);
