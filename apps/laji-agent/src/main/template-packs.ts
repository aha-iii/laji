// 「下载模板」的公共机制：定位模板源目录 + 打成 zip。
//
// 专家包模板（`templates/expert-packs/`）与技能包模板（`templates/skill-packs/`）
// 只有源目录和「什么算一个模板包」不同，其余完全一致，所以候选链、目录遍历和
// zip 写入器放在这里一份。两份 zip writer 迟早会漂移，而 zip 的 UTF-8 标志位
// （general purpose bit 11）写错一次，Windows 资源管理器就解出乱码文件名。
//
// 源只有一份（仓库顶层 `templates/` 下），打包时经 electron-builder `extraResources`
// 落到 `resources/templates/`——同一相对路径，所以候选链只有一个变量。

import * as fs from "node:fs";
import * as path from "node:path";

import { inferDevMirrorRoot } from "./ensure-dev-agent-data-dir";

/**
 * 模板源目录的候选链，按优先级排列：打包落点 → 开发镜像 → 环境变量指向的仓库 →
 * 逐级向上找到的仓库根。第一个**真的含模板包**的候选由 `resolveTemplateRoot` 挑。
 *
 * `relDir` 在「仓库根」和「resources 根」下是同一个值（`templates/<kind>`），
 * 镜像布局（`<mirror>/apps/laji-agent` 的 `../..` 就是镜像根）也自然落在链上。
 */
export function templateDirCandidates(
  appRoot: string,
  packaged: boolean,
  relDir: string,
): string[] {
  const out: string[] = [];
  const push = (p: string) => {
    const norm = path.normalize(p);
    if (!out.includes(norm)) out.push(norm);
  };

  if (packaged) {
    push(path.join(process.resourcesPath ?? "", relDir));
    const mirror = inferDevMirrorRoot(appRoot);
    if (mirror) push(path.join(mirror, relDir));
    return out;
  }

  for (const env of [process.env.LAJI_DEV_REPO, process.env.NERVE_DEV_ROOT]) {
    const root = env?.trim();
    if (!root) continue;
    push(path.join(root, relDir));
  }

  push(path.join(appRoot, "..", "..", relDir));

  let dir = appRoot;
  for (let i = 0; i < 8; i++) {
    push(path.join(dir, relDir));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return out;
}

/** 第一个满足 `isPackDir` 的候选目录；一个都没有时返回 null。 */
export function resolveTemplateRoot(
  candidates: string[],
  isPackDir: (dir: string) => boolean,
): string | null {
  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate) && isPackDir(candidate)) return candidate;
    } catch {
      // 权限 / 竞态：换下一个候选。
    }
  }
  return null;
}

/** 目录下所有文件的相对路径（`/` 分隔），供打 zip 用；读不到时返回空数组。 */
export function listPackSrcFiles(dir: string, rel = ""): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const next = rel === "" ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...listPackSrcFiles(path.join(dir, e.name), next));
    else out.push(next);
  }
  return out;
}

export interface DownloadedTemplateArchive {
  /** 目标 zip 绝对路径（用户在保存对话框里自选的位置）。 */
  file: string;
  /** 打进 zip 的包 id，已排序。 */
  packs: string[];
}

/**
 * zip 顶层的上手指南。解压后目录列表里它排最前，用户第一眼看到的就是「怎么改」。
 * 没有它，用户只能靠上传失败时的报错反推规则。
 */
export const TEMPLATE_GUIDE_FILE = "怎么改.md";

// ---------------------------------------------------------------------------
// 最小 zip 写入器（store 模式）
//
// 模板全是几 KB 的文本文件，压缩收益可以忽略，所以不引第三方 zip 依赖：
// 直接写 store 条目。必须显式置 UTF-8 标志（general purpose bit 11）——
// 包名虽然现在是 ASCII，但正文内容和将来的包名都可能带中文，
// Windows 资源管理器只认这个标志，缺了就解出乱码文件名。
// ---------------------------------------------------------------------------

const ZIP_ELF_SIGNATURE = 0x04034b50;
const ZIP_CDF_SIGNATURE = 0x02014b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_UTF8_FLAG = 0x0800;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC32_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** DOS 时间戳（zip 条目用的本地时间格式，2 秒精度）。 */
function dosDateTime(at: Date): { date: number; time: number } {
  const time = (at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2);
  const date =
    ((Math.max(at.getFullYear() - 1980, 0) & 0x7f) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
  return { date, time };
}

interface ZipEntry {
  name: string;
  data: Buffer;
}

function finalizeZip(entries: ZipEntry[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const now = dosDateTime(new Date());

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(ZIP_ELF_SIGNATURE, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    local.writeUInt16LE(0, 8); // method: store
    local.writeUInt16LE(now.time, 10);
    local.writeUInt16LE(now.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, entry.data);

    const cdf = Buffer.alloc(46);
    cdf.writeUInt32LE(ZIP_CDF_SIGNATURE, 0);
    cdf.writeUInt16LE(20, 4);
    cdf.writeUInt16LE(20, 6);
    cdf.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    cdf.writeUInt16LE(0, 10);
    cdf.writeUInt16LE(now.time, 12);
    cdf.writeUInt16LE(now.date, 14);
    cdf.writeUInt32LE(crc, 16);
    cdf.writeUInt32LE(entry.data.length, 20);
    cdf.writeUInt32LE(entry.data.length, 24);
    cdf.writeUInt16LE(nameBuf.length, 28);
    cdf.writeUInt32LE(offset, 42);
    central.push(cdf, nameBuf);

    offset += local.length + nameBuf.length + entry.data.length;
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

/**
 * 把模板目录下的指定包打进 `zipPath`（用户在另存为对话框里选的位置），
 * zip 顶层就是各包目录，解压即得可编辑的包结构。已存在的文件由系统保存
 * 对话框负责确认覆盖，这里直接写。`packIds` 为空视为没有模板可用，抛错。
 */
export function zipTemplateDir(
  root: string,
  zipPath: string,
  packIds: string[],
  guideFile: string = TEMPLATE_GUIDE_FILE,
): DownloadedTemplateArchive {
  const ids = [...packIds].sort();
  if (ids.length === 0) throw new Error("no template packs to export");
  const entries: ZipEntry[] = [];
  // 指南放第一条：解压后目录列表里它排最前，用户第一眼看到的就是「怎么改」。
  const guide = path.join(root, guideFile);
  if (fs.existsSync(guide)) {
    entries.push({ name: guideFile, data: fs.readFileSync(guide) });
  }
  for (const id of ids) {
    const packDir = path.join(root, id);
    for (const rel of listPackSrcFiles(packDir)) {
      entries.push({
        // zip 规范用 `/` 分隔，Windows 的 `path.join` 产生的 `\` 必须归一。
        name: `${id}/${rel.replace(/\\/g, "/")}`,
        data: fs.readFileSync(path.join(packDir, ...rel.split("/"))),
      });
    }
  }
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  fs.writeFileSync(zipPath, finalizeZip(entries));
  return { file: zipPath, packs: ids };
}
