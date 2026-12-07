import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

import {
  AUDIO_EXT,
  collectFiles,
  dropWrapperDir,
  materializeAsset,
  splitRel,
  type AssetKind,
  type AssetPackEntry,
  type PackFile,
} from "./cast-pack";
import { MEDIA_DIR } from "./studio-media";

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);
const TEXT_EXT = new Set([".md", ".markdown", ".txt"]);

/**
 * 顶层目录名决定一份文件去哪。
 *
 * 只有这一层是约定：目录里怎么摆是自由的。用户导一包自己的物料时，
 * 通常脑子里已经有一个「剧本 / 角色 / 场景」的分类，照着它读就行。
 */
const ROOT_OF = [
  { kind: "script", re: /^(剧本|脚本|正文|分集|大纲|scripts?)$/i },
  { kind: "role", re: /^(角色|人物|演员|cast|characters?|roles?)$/i },
  { kind: "scene", re: /^(场景|地点|scenes?|locations?)$/i },
  { kind: "prop", re: /^(道具|物件|props?)$/i },
  { kind: "setting", re: /^(设定|全局|设定集|settings?|global)$/i },
] as const;

const COVER_HINT = /(封面|海报|主图|cover|poster|hero)/i;
const STYLE_HINT = /(风格|调性|提示词|style|look|tone)/i;
/* 设定屏的「风格」「题材」是两个标签，不是句子；只认文件名对得上的那几份。 */
const STYLE_LABEL_HINT = /^(风格|调性|style|look)$/i;
const GENRE_HINT = /^(题材|类型|分类|genre|category)$/i;
/** 风格名都很短（「都市冷调」）；写成整句的是要当提示词用的。 */
const LABEL_MAX = 16;
const NEGATIVE_HINT = /(禁忌|不要|禁止|负向|negative|avoid|ban)/i;
const CAST_HINT = /(人物|角色表|人设表|关系|cast|people)/i;
/* 没有分类目录的包，靠目录名自己说自己是哪类；说不出来的当角色。 */
const SCENE_HINT = /(场景|地点|外景|内景|scene|location)/i;
const PROP_HINT = /(道具|物件|prop)/i;
const FLAT_SCRIPT_HINT = /(剧本|脚本|正文|分集|大纲|script|episode)/i;
/* 场记、分镜表这类现场记录既不是剧本也不是风格，倒进全片提示词只会把出图带偏。 */
const FLAT_SKIP_HINT = /(场记|分镜|拍摄|通告|shotlist|storyboard)/i;
/* 项目卡是写给人看的，不是提示词：整张卡并进去会撑满每条镜头提示。 */
const README_HINT = /^(readme|项目卡|说明)$/i;

export type ProjectPackAsset = {
  name: string;
  desc: string;
  portrait: string | null;
  looks: { name: string; rel: string }[];
  /** 卡片声线（目录里的台词录音）；没有就是 null。 */
  voice?: { name: string; rel: string } | null;
};

export type ProjectPackImport = {
  /** 每一集的正文，按文件名顺序；空数组表示包里没剧本。 */
  script: { name: string; text: string }[];
  /** 项目封面的工作区相对路径。 */
  cover: string | null;
  /** 人物表原文；解析成卡片人设交给渲染层，主进程不重复实现那套规则。 */
  castSheet: string | null;
  roles: ProjectPackAsset[];
  scenes: ProjectPackAsset[];
  props: ProjectPackAsset[];
  /** 全片风格提示词，拼进每条镜头提示前。 */
  style: string;
  /** 设定屏「风格」的候选：`设定/风格.md` 写的是单行短名时给，长句仍进 style。 */
  styleLabel: string;
  /** 设定屏「题材」：`设定/题材.md` 的第一行。 */
  genre: string;
  /** 全片禁忌，写成负向句挂在提示后面。 */
  negative: string;
  warnings: string[];
};

function tidy(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

/**
 * 把一份设定文本当「标签」读：只认单行短文本，去掉列表符号。
 * 写成一整段的返回空串，交给上层当提示词处理。
 */
function labelOf(text: string, max = LABEL_MAX): string {
  const lines = text
    .split("\n")
    .map((line) => line.replace(/^[-*·•]\s*/, "").trim())
    .filter((line) => line !== "");
  if (lines.length !== 1) return "";
  const one = lines[0]!;
  return one.length <= max ? one : "";
}

function extOf(name: string): string {
  return path.extname(name).toLowerCase();
}

function stemOf(name: string): string {
  const base = path.basename(name);
  return base.slice(0, base.length - path.extname(base).length).trim();
}

/** 项目名当文件名前缀：路径分隔符、控制字符换掉，别让封面名字把路径撑断。 */
function fileSafe(raw: string): string {
  return (
    raw
      .replace(/[/\\:*?"<>|\u0000-\u001f]/g, "-")
      .replace(/^\.+/, "")
      .trim()
      .slice(0, 40) || "项目"
  );
}

/**
 * 读一个项目包：zip 或文件夹都行。
 *
 * 认不出、放错位置的一律进 warnings 交回界面，不静默丢——用户导一次包，
 * 得知道哪几样没进去、为什么。
 */
export async function importProjectPack(
  workspace: string,
  source: string,
  dramaDir?: string,
): Promise<ProjectPackImport> {
  /* 这部别自己的素材目录：`素材/<名称-id>/…`。没给就照旧落 `素材/`。 */
  const scope = dramaDir === undefined || dramaDir.trim() === "" ? "" : "/" + fileSafe(dramaDir);
  const files: PackFile[] = await collectFiles(source);
  const warnings: string[] = [];
  const parts = dropWrapperDir(files.map((f) => ({ segments: splitRel(f.rel), file: f })), (name) =>
    ROOT_OF.some((r) => r.re.test(name)),
  );

  const scripts: { name: string; text: string }[] = [];
  const settingTexts: { name: string; text: string }[] = [];
  const coverFiles: PackFile[] = [];

  /* 目录名 → 该目录下的条目，最后一次性交给 materializeAsset 建卡。 */
  const groups = new Map<string, { kind: AssetKind; name: string; entries: AssetPackEntry[] }>();
  const addGroup = (kind: AssetKind, name: string, entry: AssetPackEntry) => {
    const key = kind + "/" + name;
    const hit = groups.get(key);
    if (hit === undefined) groups.set(key, { kind, name, entries: [entry] });
    else hit.entries.push(entry);
  };

  for (const part of parts) {
    const [top, ...rest] = part.segments;
    if (top === undefined) continue;
    const entry: AssetPackEntry = { name: part.file.rel, data: part.file.data };
    const slot = ROOT_OF.find((r) => r.re.test(top));
    const ext = extOf(rest[rest.length - 1] ?? top);

    if (slot === undefined) {
      /* 没有分类目录的包：按「一个目录 = 一张卡」读。
         现成物料多是 `王主管/定妆.png` `丁晚/造型-职场.png` 这种写法，
         要他先套一层 角色/ 才有反应，等于把整个包退回去。 */
      if (rest.length >= 1) {
        const kind: AssetKind = PROP_HINT.test(top) ? "道具" : SCENE_HINT.test(top) ? "场景" : "角色";
        if (IMAGE_EXT.has(ext) || TEXT_EXT.has(ext) || AUDIO_EXT.has(ext)) addGroup(kind, top, entry);
        else warnings.push(`${part.file.rel} 不是图片、文本或录音，跳过了`);
        continue;
      }
      if (IMAGE_EXT.has(ext)) {
        if (COVER_HINT.test(top)) coverFiles.push(part.file);
        else addGroup("角色", stemOf(part.file.rel), entry);
        continue;
      }
      if (TEXT_EXT.has(ext)) {
        const text = tidy(part.file.data.toString("utf8"));
        if (README_HINT.test(stemOf(part.file.rel))) continue;
        if (FLAT_SCRIPT_HINT.test(top)) scripts.push({ name: stemOf(part.file.rel), text });
        else if (FLAT_SKIP_HINT.test(top)) warnings.push(`${part.file.rel} 像现场记录，没当剧本也没当设定，跳过了`);
        else settingTexts.push({ name: stemOf(part.file.rel), text });
        continue;
      }
      warnings.push(`${part.file.rel} 不在任何分类目录里，跳过了`);
      continue;
    }

    if (slot.kind === "script") {
      if (!TEXT_EXT.has(ext)) {
        warnings.push(`${part.file.rel} 不是文本，剧本目录只收 .md/.txt`);
        continue;
      }
      scripts.push({ name: stemOf(part.file.rel), text: tidy(part.file.data.toString("utf8")) });
      continue;
    }

    if (slot.kind === "setting") {
      if (!TEXT_EXT.has(ext)) {
        warnings.push(`${part.file.rel} 不是文本，设定目录只收 .md/.txt`);
        continue;
      }
      settingTexts.push({ name: stemOf(part.file.rel), text: tidy(part.file.data.toString("utf8")) });
      continue;
    }

    /* 角色 / 场景 / 道具：第二层是卡名，没第二层就把文件名当卡名
       （`角色/丁晚.jpg` + `角色/丁晚.md` 这种平铺写法）。 */
    const kind: AssetKind = slot.kind === "role" ? "角色" : slot.kind === "scene" ? "场景" : "道具";
    const cardName = rest.length >= 2 ? rest[0]! : stemOf(part.file.rel);
    if (rest.length >= 2 || IMAGE_EXT.has(ext) || TEXT_EXT.has(ext)) addGroup(kind, cardName, entry);
    else warnings.push(`${part.file.rel} 不是图片也不是文本，跳过了`);
  }

  /* 三张清单分开建卡，落盘目录各自一份。 */
  const built = { 角色: [] as ProjectPackAsset[], 场景: [] as ProjectPackAsset[], 道具: [] as ProjectPackAsset[] };
  for (const group of groups.values()) {
    const made = await materializeAsset(
      workspace,
      group.name,
      group.entries,
      warnings,
      [],
      group.kind,
      dramaDir,
    );
    if (made !== null) built[group.kind].push(made);
  }

  let cover: string | null = null;
  const coverFile = coverFiles[0];
  if (coverFile !== undefined) {
    const dirRel = `${MEDIA_DIR}${scope}/封面`;
    const dir = path.join(workspace, ...dirRel.split("/"));
    await mkdir(dir, { recursive: true });
    /*
     * 工作区是所有短剧共用的，以前直接用包里的原名（「封面.png」），
     * 第二部一导入就把第一部的图盖掉，两张卡最后指向同一张。
     * 现在每部一个目录，同一部重导只换自己那张。
     */
    const stem = fileSafe(stemOf(source));
    const ext = path.extname(coverFile.rel) || ".png";
    const name = `${stem}-封面${ext}`;
    await writeFile(path.join(dir, name), coverFile.data);
    cover = `${dirRel}/${name}`;
  }

  const pick = (re: RegExp): string =>
    settingTexts
      .filter((s) => re.test(s.name))
      .map((s) => s.text)
      .join("\n\n")
      .trim();

  /* 题材/风格名先取走：风格.md 写成「都市冷调」就是选风格，写成一句风格描述仍进提示词。 */
  const genre = labelOf(pick(GENRE_HINT), 24);
  const styleLabel =
    settingTexts
      .filter((s) => STYLE_LABEL_HINT.test(s.name))
      .map((s) => labelOf(s.text))
      .find((one) => one !== "") ?? "";
  const isStyleLabel = (s: { name: string; text: string }): boolean =>
    styleLabel !== "" && STYLE_LABEL_HINT.test(s.name) && labelOf(s.text) === styleLabel;

  const style = settingTexts
    .filter((s) => STYLE_HINT.test(s.name) && !isStyleLabel(s))
    .map((s) => s.text)
    .join("\n\n")
    .trim();
  const negative = pick(NEGATIVE_HINT);
  const castSheet = settingTexts.find((s) => CAST_HINT.test(s.name) && !STYLE_HINT.test(s.name))?.text ?? null;

  /* 认不出类别的设定文件不丢：并入全片提示词，并说清并了哪几份。 */
  const used = new Set<string>();
  for (const s of settingTexts) {
    if (
      STYLE_HINT.test(s.name) ||
      NEGATIVE_HINT.test(s.name) ||
      CAST_HINT.test(s.name) ||
      (genre !== "" && GENRE_HINT.test(s.name))
    ) {
      used.add(s.name);
    }
  }
  const leftovers = settingTexts.filter((s) => !used.has(s.name));
  if (leftovers.length > 0) {
    warnings.push(`设定里没认出的 ${leftovers.map((s) => s.name).join("、")} 已并入全片提示词`);
  }

  return {
    script: scripts.sort((a, b) => a.name.localeCompare(b.name, "zh")),
    cover,
    castSheet,
    roles: built.角色,
    scenes: built.场景,
    props: built.道具,
    style: [style, ...leftovers.map((s) => s.text)].filter((x) => x !== "").join("\n\n"),
    styleLabel,
    genre,
    negative,
    warnings,
  };
}
