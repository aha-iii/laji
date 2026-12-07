/**
 * 只读 zip：不引依赖，够用就停。
 *
 * 素材包是用户自己在 Finder / 资源管理器里打包的，只会出现 stored(0) 和 deflate(8)
 * 两种存法，所以这里只支持这两种。zip64、加密、分卷一律拒绝并说清原因——
 * 与其猜着解，不如让用户改成直接选文件夹。
 */
import { inflateRawSync } from "node:zlib";

export type ZipEntry = { name: string; data: Buffer };

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

/** 单个包的上限：再大基本是塞了成片视频，不该走这条路。 */
const MAX_ENTRY_BYTES = 300 * 1024 * 1024;
const MAX_TOTAL_BYTES = 600 * 1024 * 1024;

export class ZipError extends Error {}

export function readZip(buf: Buffer): ZipEntry[] {
  const eocd = findEocd(buf);
  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff || total === 0xffff) {
    throw new ZipError("这是 zip64 包，暂不支持；把文件夹直接拖进来导入更省事");
  }
  if (cdOffset >= buf.length) throw new ZipError("压缩包结构不完整（找不到目录区）");

  const out: ZipEntry[] = [];
  let p = cdOffset;
  let sum = 0;
  for (let i = 0; i < total; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CENTRAL) {
      throw new ZipError("压缩包结构不完整（目录区被截断）");
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const rawSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localAt = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;

    /* 目录条目、macOS 的 _MACOSX 和 .DS_Store 都不是素材。 */
    if (name.endsWith("/") || name.startsWith("__MACOSX/") || name.endsWith(".DS_Store")) continue;
    if ((flags & 0x1) !== 0) throw new ZipError(`${name} 加了密码，先解压再加进来`);
    if (rawSize > MAX_ENTRY_BYTES) throw new ZipError(`${name} 单文件超过 300MB，改用直接选文件夹`);

    if (localAt + 30 > buf.length || buf.readUInt32LE(localAt) !== SIG_LOCAL) {
      throw new ZipError(`${name} 的本地头不对，包可能坏了`);
    }
    const lNameLen = buf.readUInt16LE(localAt + 26);
    const lExtraLen = buf.readUInt16LE(localAt + 28);
    const start = localAt + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    if (raw.length !== compSize) throw new ZipError(`${name} 数据被截断`);

    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else throw new ZipError(`${name} 用了不支持的压缩方式（${method}），重新打一次包或直接选文件夹`);

    sum += data.length;
    if (sum > MAX_TOTAL_BYTES) throw new ZipError("包解开超过 600MB，分批导入吧");
    out.push({ name, data });
  }
  return out;
}

/** EOCD 在文件末尾，但后面可能跟 64KB 以内的注释，所以从尾部往回找签名。 */
function findEocd(buf: Buffer): number {
  const from = Math.max(0, buf.length - 0x10000 - 22);
  for (let i = buf.length - 22; i >= from; i -= 1) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  throw new ZipError("这不是一个 zip 包（找不到目录末尾标记）");
}
