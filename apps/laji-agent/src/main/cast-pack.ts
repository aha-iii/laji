/**
 * 智能导入：一个 zip 或一个文件夹，按人名分目录，一次把角色卡建好。
 *
 * 认的结构（宽松）：
 *
 *   王主管/定妆.jpg          → 角色卡「王主管」的定妆照
 *   王主管/人设.md           → 这张卡的人设（年龄、外貌、性格随便写）
 *   王主管/造型-西装.jpg     → 一条造型
 *   王主管/造型-工装.jpg     → 又一条造型
 *   剧本.md                  → 顺带认出来的剧本（放在包根部）
 *
 * 也认平铺写法：`王主管.jpg` + `王主管.md` 摆在包根上，照样配成一张卡。
 * 认不出来的一律进 warnings，让界面老实说哪几个没进来，而不是悄悄丢掉。
 */
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { MEDIA_DIR } from "./studio-media";
import { readZip } from "./zip-read";

export type CastPackLook = { name: string; rel: string };

export type CastPackRole = {
  name: string;
  /** 人设原文：年龄、外貌、性格、口头禅，用户怎么写就怎么存。 */
  desc: string;
  /** 定妆照的工作区相对路径；没图就是 null。 */
  portrait: string | null;
  looks: CastPackLook[];
  /** 一条声线（台词.wav 之类）；包里没录音就是 null。 */
  voice: { name: string; rel: string } | null;
};

export type CastPackImport = {
  roles: CastPackRole[];
  /** 包里认出来的剧本；界面决定要不要用它覆盖当前这一集。 */
  scriptText: string | null;
  scriptName: string | null;
  warnings: string[];
};

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);
const TEXT_EXT = new Set([".md", ".markdown", ".txt"]);
const AUDIO_EXT = new Set([".wav", ".mp3", ".m4a", ".aac", ".ogg", ".flac"]);

const VOICE_HINT = /(台词|声线|配音|念白|voice|line|speech|sample)/i;

const PORTRAIT_HINT = /(定妆|主图|正脸|封面|首图|portrait|cover|face|hero)/i;
const LOOK_HINT = /(造型|服装|look|outfit|costume)/i;
const SCRIPT_HINT = /(剧本|脚本|script|正文|分集|大纲|episode)/i;

const MAX_ROLES = 80;

/** 卡片的三个页签：一样的读法，只落不同的目录。 */
export type AssetKind = "角色" | "场景" | "道具";
export type AssetPackEntry = { name: string; data: Buffer };

/** 一部剧自己的素材根：`素材/<名称-id>/角色`。没给剧目录时退回旧的 `素材/角色`。 */
const assetDirOf = (kind: AssetKind, dramaDir?: string) =>
  dramaDir === undefined || dramaDir.trim() === ""
    ? `${MEDIA_DIR}/${kind}`
    : `${MEDIA_DIR}/${safeName(dramaDir)}/${kind}`;

export type PackFile = { rel: string; data: Buffer };

/**
 * 读一个包并整理成角色卡数据，图片按 `素材/角色/<名字>/` 落盘。
 *
 * @param source 用户选的 zip 文件路径，或者一个目录路径
 */
export async function importCastPack(
  workspace: string,
  source: string,
  dramaDir?: string,
): Promise<CastPackImport> {
  const files = await collectFiles(source);
  const warnings: string[] = [];
  if (files.length === 0) {
    return { roles: [], scriptText: null, scriptName: null, warnings: ["包里没有文件"] };
  }

  const parts = files.map((f) => ({ segments: splitRel(f.rel), file: f }));
  const kept = dropWrapperDir(parts, (name) =>
    SCRIPT_HINT.test(name) || /^(角色|人物|场景|道具|设定|素材|参考)$/.test(name),
  );

  /** 根级：剧本文件单独收；平铺的「名字.图 + 名字.md」按名字配对成角色。 */
  const rootFiles: { name: string; data: Buffer }[] = [];
  const dirs = new Map<string, { name: string; data: Buffer }[]>();
  for (const { segments, file } of kept) {
    if (segments.length === 1) {
      rootFiles.push({ name: segments[0] as string, data: file.data });
      continue;
    }
    const key = segments[0] as string;
    const bucket = dirs.get(key) ?? [];
    bucket.push({ name: segments.slice(1).join("/"), data: file.data });
    dirs.set(key, bucket);
  }

  const roles: CastPackRole[] = [];
  for (const [dirName, entries] of dirs) {
    if (roles.length >= MAX_ROLES) {
      warnings.push(`角色超过 ${MAX_ROLES} 个，后面的没导`);
      break;
    }
    if (isJunkDir(dirName)) continue;
    /* `剧本/` `正文/` `大纲/` 这种目录不是角色：里面的文本当正文候选收走，
       不建一张叫「剧本」的卡。 */
    if (SCRIPT_HINT.test(dirName)) {
      for (const e of entries) {
        const ext = path.extname(e.name).toLowerCase();
        if (TEXT_EXT.has(ext) || ext === ".srt" || ext === ".json") {
          rootFiles.push({ name: `${dirName}/${e.name}`, data: e.data });
        }
      }
      continue;
    }
    const role = await materialize(workspace, dirName, entries, warnings, [], "角色", dramaDir);
    if (role !== null) roles.push(role);
  }

  /* 平铺写法：`大雄.png` 旁边摆一个 `大雄.md`。 */
  const loose = new Map<string, { images: string[]; texts: Buffer[] }>();
  for (const f of rootFiles) {
    const ext = path.extname(f.name).toLowerCase();
    const base = f.name.slice(0, f.name.length - ext.length).trim();
    const isImage = IMAGE_EXT.has(ext);
    if (!isImage && !TEXT_EXT.has(ext)) continue;
    /* 根级文本里叫「剧本」的不是角色，留给剧本通道。 */
    if (!isImage && SCRIPT_HINT.test(base)) continue;
    const slot = loose.get(base) ?? { images: [], texts: [] };
    if (isImage) slot.images.push(f.name);
    else slot.texts.push(f.data);
    loose.set(base, slot);
  }
  for (const [name, slot] of loose) {
    if (roles.length >= MAX_ROLES) break;
    if (slot.images.length === 0 && slot.texts.length === 0) continue;
    const entries = slot.images.map((fileName) => ({
      name: fileName,
      data: rootFiles.find((r) => r.name === fileName)?.data ?? Buffer.alloc(0),
    }));
    const role = await materialize(
      workspace,
      name,
      entries,
      warnings,
      slot.texts.map((b) => b.toString("utf8")),
      "角色",
      dramaDir,
    );
    if (role !== null) roles.push(role);
  }

  const script = pickScript(rootFiles);
  return {
    roles,
    scriptText: script?.text ?? null,
    scriptName: script?.name ?? null,
    warnings,
  };
}

/** 一个角色目录 → 一张卡：图分定妆/造型，文本拼成人设。 */
async function materialize(
  workspace: string,
  rawName: string,
  entries: { name: string; data: Buffer }[],
  warnings: string[],
  extraTexts: string[] = [],
  kind: AssetKind = "角色",
  dramaDir?: string,
): Promise<CastPackRole | null> {
  const name = cleanRoleName(rawName);
  if (name === "") return null;

  const images = entries
    .filter((e) => IMAGE_EXT.has(path.extname(e.name).toLowerCase()) && e.data.length > 0)
    .sort((a, b) => rankImage(a.name) - rankImage(b.name) || a.name.localeCompare(b.name, "zh"));
  const texts = [
    ...entries
      .filter((e) => {
        const ext = path.extname(e.name).toLowerCase();
        if (!TEXT_EXT.has(ext)) return false;
        /* 角色目录里摆的剧本不是人设：并进去只会把「45 岁地中海」变成一整集台词。 */
        if (SCRIPT_HINT.test(e.name)) {
          warnings.push(`${name}/${e.name} 看着像剧本，没当人设用（放包根或 剧本/ 目录里）`);
          return false;
        }
        return true;
      })
      .sort((a, b) => a.name.localeCompare(b.name, "zh"))
      .map((e) => e.data.toString("utf8")),
    ...extraTexts,
  ];
  const desc = descOf(texts.map(joinLines), name);

  const dirRel = `${assetDirOf(kind, dramaDir)}/${safeName(name)}`;
  const absDir = path.join(workspace, ...dirRel.split("/"));
  await mkdir(absDir, { recursive: true });

  const written: { name: string; rel: string }[] = [];
  for (const img of images) {
    const fileName = safeName(path.basename(img.name));
    const abs = path.join(absDir, fileName);
    try {
      await writeFile(abs, img.data);
      written.push({ name: fileName, rel: `${dirRel}/${fileName}` });
    } catch (e) {
      warnings.push(`${name}/${img.name} 写不进去：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (written.length === 0 && desc === "") {
    warnings.push(`${name} 里既没图也没人设，跳过`);
    return null;
  }
  const portrait = written[0]?.rel ?? null;
  const looks = written.slice(1).map((w) => ({ name: lookNameOf(w.name), rel: w.rel }));
  const voice = await writeVoice(absDir, dirRel, name, entries, warnings);
  return { name, desc, portrait, looks, voice };
}

/** 目录里的录音 → 卡片声线。优先名字写了「台词/配音/声线」的那条。 */
async function writeVoice(
  absDir: string,
  dirRel: string,
  name: string,
  entries: { name: string; data: Buffer }[],
  warnings: string[],
): Promise<{ name: string; rel: string } | null> {
  const audio = entries
    .filter((e) => AUDIO_EXT.has(path.extname(e.name).toLowerCase()) && e.data.length > 0)
    .sort(
      (a, b) =>
        (VOICE_HINT.test(path.basename(a.name)) ? 0 : 1) - (VOICE_HINT.test(path.basename(b.name)) ? 0 : 1) ||
        a.name.localeCompare(b.name, "zh"),
    )[0];
  if (audio === undefined) return null;
  const fileName = safeName(path.basename(audio.name));
  try {
    await writeFile(path.join(absDir, fileName), audio.data);
  } catch (e) {
    warnings.push(`${name}/${audio.name} 写不进去：${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  const label = path.basename(fileName, path.extname(fileName)).trim() || "台词";
  return { name: label, rel: `${dirRel}/${fileName}` };
}

/** 定妆照排在造型前面：文件名里写了「定妆/封面/portrait」的优先，其余按名字序。 */
function rankImage(fileName: string): number {
  const base = path.basename(fileName);
  if (PORTRAIT_HINT.test(base)) return 0;
  if (LOOK_HINT.test(base)) return 2;
  return 1;
}

function lookNameOf(fileName: string): string {
  const base = path.basename(fileName, path.extname(fileName));
  return base.replace(/^\d+[\s._-]*/, "").replace(LOOK_HINT, "").replace(/^[\s._-]+/, "").trim() || base;
}

function joinLines(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .trim();
}

/** 人设是 markdown：`#` 标题、`---` 分隔线、`-` 列表、`**` 强调直接上卡面，
    就成了一串 ########的花。卡片只有三行位置，这里先把标记剥干净。 */
function plainTextOf(md: string): string {
  return md
    .replace(/\r\n?/g, "\n")
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/^\s{0,3}#{1,6}[^\n]*$/gm, "")
    .replace(/^\s{0,3}[-*_]{3,}\s*$/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/** 卡面那句简介：剥掉标记后取靠前的几行，到一句话能读完为止（卡片只给三行）。 */
function descOf(texts: string[], name: string): string {
  const lines = texts
    .map(plainTextOf)
    .join("\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && l !== name);
  let out = "";
  for (const line of lines) {
    if (out === "") {
      out = line;
    } else {
      out = `${/[\u3002.!?\uff01\uff1f\u2026]$/.test(out) ? out : `${out}\u3002`}${line}`;
    }
    if (out.length >= 80) break;
  }
  return out.slice(0, 140);
}

/** 目录名当角色名：去掉序号前缀和包裹符号，别把 `01_王主管` 挂到卡上。 */
function cleanRoleName(raw: string): string {
  return raw
    .replace(/^\d+[\s._-]+/, "")
    .replace(/^[_\-.\s]+/, "")
    .replace(/[（(]\s*$/g, "")
    .trim()
    .slice(0, 24);
}

function isJunkDir(name: string): boolean {
  return name.startsWith(".") || name === "__MACOSX" || name.toLowerCase() === "素材";
}

/** 文件名安全化：路径分隔符、控制字符一律换掉；中文原样留着。 */
function safeName(raw: string): string {
  return (
    raw
      .replace(/[/\\:*?"<>|\u0000-\u001f]/g, "-")
      .replace(/^\.+/, "")
      .trim()
      .slice(0, 80) || "未命名"
  );
}

/** 剧本：根级文本里名字带「剧本/脚本/正文」的那份；只有一份文本时也认。 */
function pickScript(rootFiles: { name: string; data: Buffer }[]): { name: string; text: string } | null {
  const texts = rootFiles.filter((f) => {
    const ext = path.extname(f.name).toLowerCase();
    return TEXT_EXT.has(ext) || [".json", ".srt"].includes(ext);
  });
  if (texts.length === 0) return null;
  /* 拿整条路径测：`剧本/第 1 集.md` 的重点在目录名上。 */
  const named = texts.find((f) => SCRIPT_HINT.test(f.name));
  const picked = named ?? (texts.length === 1 ? texts[0] : undefined);
  if (picked === undefined) return null;
  const text = picked.data.toString("utf8").trim();
  if (text === "") return null;
  return { name: picked.name, text };
}

async function collectFiles(source: string): Promise<PackFile[]> {
  let info;
  try {
    info = await stat(source);
  } catch {
    /* 选完到读之间被移走这种情况，报「找不到这个文件」；把 ENOENT 原样退回界面只会是一行没人看得懂的路径。 */
    throw new Error("找不到这个文件夹或 zip，可能刚被移走了，重新选一次");
  }
  if (info.isDirectory()) return collectDir(source, source);
  const buf = await readFile(source).catch(() => {
    throw new Error("这个文件读不动，检查一下有没有被占用或权限受限");
  });
  return readZip(buf).map((e) => ({ rel: e.name, data: e.data }));
}

async function collectDir(root: string, dir: string, depth = 0): Promise<PackFile[]> {
  if (depth > 4) return [];
  const out: PackFile[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectDir(root, abs, depth + 1)));
      continue;
    }
    try {
      out.push({ rel: path.relative(root, abs).split(path.sep).join("/"), data: await readFile(abs) });
    } catch {
      // 读不动的单个文件跳过就好，别让整包失败
    }
  }
  return out;
}

function splitRel(rel: string): string[] {
  return rel
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/**
 * 整包被套了一层目录（`角色包/王主管/…`）时把它剥掉，否则每个人都会被当成
 * 一个叫「角色包」的角色目录下的子路径。
 *
 * 用户压包时把同一层文件夹套两遍（`剧名/剧名/角色/…`）很常见，所以一直剥到
 * 出现 `isCategorized` 认得的那层为止；分类目录必须留住，否则里面的人会被
 * 摊平成一张叫「剧名」的大卡。
 */
function dropWrapperDir(
  parts: { segments: string[]; file: PackFile }[],
  isCategorized: (name: string) => boolean = () => false,
): { segments: string[]; file: PackFile }[] {
  let cur = parts;
  for (let depth = 0; depth < 4; depth += 1) {
    const first = cur[0]?.segments[0];
    if (first === undefined || isCategorized(first)) return cur;
    const sameTop = cur.every((p) => p.segments[0] === first);
    const nested = cur.every((p) => p.segments.length >= 2);
    if (!sameTop || !nested) return cur;
    cur = cur.map((p) => ({ segments: p.segments.slice(1), file: p.file }));
  }
  return cur;
}

/* 项目包（剧本 + 封面 + 角色/场景/道具 + 全局设定）复用这里的读法：
   同一个文件名规则只该有一份实现，两边各写一套早晚会跑偏。 */
export { collectFiles, dropWrapperDir, AUDIO_EXT, materialize as materializeAsset, splitRel };
