import type { FileChange, FileChangeKind } from "@laji/client-core/shared/events";
import type { PlanItem, RunItem } from "@laji/client-core/shared/model";
import { toolCategory } from "@laji/client-core/shared/args";
import { collectWriteToolEntries } from "./collect-write-tools";
import { fileBasename } from "./file-change-preview";
import { parsePlanTitle } from "./run-activity";

/**
 * 产物：这一轮 Run **交给用户的东西**（能打开、能拿走），与「文件变更」（改了什么、能撤销）并列。
 *
 * 两者的定位不同，所以同一个文件出现在两边是允许的：变更回答「改了什么」，产物回答「在哪打开」。
 * 这里只负责**列清单**，不做去重、不算增删行数。
 *
 * 界定规则（什么该进产物、什么只能进变更）见 `docs/design/产物与变更-界定规则与竞品对照.md`：
 * 判定依据是「有没有一次显式交付动作」，不是扩展名，也不是「写了盘」——下面的 `EXT_BADGE`
 * 只是已经入列的产物怎么显示角标，不构成入列条件。
 */
export interface RunArtifact {
  /** 稳定 key：同一轮里同一种产物的幂等标识。 */
  id: string;
  /** 行首类型角标（PLAN / HTML / MD …）。 */
  badge: string;
  /** 展示名：文件名；旧 daemon 没给落盘路径时退回计划标题。 */
  name: string;
  /** 工作区相对路径；空串 = 没有落盘路径（旧 daemon）。 */
  path: string;
  /** 卡片怎么画；媒体一律看它，不再在组件里各自拼扩展名。 */
  media: ArtifactMedia;
  /** 产出它的那一轮；会话级合并后用来跳回轮次。 */
  runId?: string;
  /** 计划产物：点击用正文打开计划面板。 */
  plan?: { callId: string; title: string; markdown: string };
}

/** 扩展名 → 角标。命中不到就取大写扩展名前 4 位，再不行 `FILE`。 */
const EXT_BADGE: Record<string, string> = {
  md: "MD",
  markdown: "MD",
  html: "HTML",
  htm: "HTML",
  pdf: "PDF",
  csv: "CSV",
  json: "JSON",
  xlsx: "XLSX",
  xls: "XLSX",
  png: "IMG",
  jpg: "IMG",
  jpeg: "IMG",
  gif: "IMG",
  webp: "IMG",
  svg: "SVG",
  txt: "TXT",
  sh: "SH",
  bat: "BAT",
  ps1: "PS1",
  py: "PY",
  js: "JS",
  ts: "TS",
  tsx: "TSX",
  css: "CSS",
  // 归档/安装包/字幕/字体：兜底会截出 “SQLI”“WOFF” 这种半截字，这里一次写全。
  zip: "ZIP",
  "7z": "7Z",
  tar: "TAR",
  gz: "GZ",
  tgz: "TGZ",
  dmg: "DMG",
  pkg: "PKG",
  exe: "EXE",
  msi: "MSI",
  apk: "APK",
  iso: "ISO",
  deb: "DEB",
  rpm: "RPM",
  srt: "SRT",
  vtt: "VTT",
  lrc: "LRC",
  ttf: "TTF",
  otf: "OTF",
  woff: "WOFF",
  sql: "SQL",
  sqlite: "DB",
  ipynb: "NBT",
};

/** 文件名 → 小写扩展名；没有后缀就空串。 */
function extOfName(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

/** 角标只看文件名后缀：`.laji/plans/x.plan.md` 归 PLAN，其余按扩展名。 */
export function artifactBadge(path: string): string {
  if (isPlanArchivePath(path)) return "PLAN";
  const ext = extOfName(fileBasename(path));
  if (!ext) return "FILE";
  return EXT_BADGE[ext] ?? ext.toUpperCase().slice(0, 4);
}

/** 计划归档文件（`plan_archive::archive` 的产物）。 */
export function isPlanArchivePath(path: string): boolean {
  return /\.plan\.md$/i.test(path);
}

/**
 * 交付目录：写进这里的文件就是「交给用户的东西」。
 *
 * 入列条件刻意不是扩展名——模型写进 `src/` 的 `report.md` 是代码改动，写进 `产物/` 的是成品。
 * 目录约定与 studio-media 的 `OUTPUT_DIR` 同一个（素材/ 与 产物/），不要各写一份。
 */
export const ARTIFACT_DIR = "产物";

/** 卡片形态；只决定怎么画，不管能不能盘。 */
export type ArtifactMedia = "video" | "image" | "audio" | "doc";

/** 扩展名 → 卡片形态。与主进程 `mediaKindOfRel` 同一套扩展名。 */
export function artifactMediaOf(path: string): ArtifactMedia {
  const ext = extOfName(fileBasename(path));
  if (ext === "mp4" || ext === "mov" || ext === "webm" || ext === "m4v") return "video";
  if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp" || ext === "gif" || ext === "avif") {
    return "image";
  }
  if (ext === "mp3" || ext === "wav" || ext === "m4a" || ext === "flac" || ext === "aac" || ext === "ogg") {
    return "audio";
  }
  return "doc";
}

/** 工作区相对路径是否落在交付目录下。 */
export function isArtifactPath(path: string): boolean {
  const rel = path.replace(/^\.\//, "").replace(/\\/g, "/");
  return rel === ARTIFACT_DIR || rel.startsWith(`${ARTIFACT_DIR}/`);
}

/**
 * 能被拿走读/播的扩展名。
 *
 * 以前只靠「写进 `产物/`」认交付，结果 `touch samples/demo.mp4` 这类 shell 落盘、
 * 或用户指定的输出目录（`samples/` `out/`）全部凭空消失——面板显示「还没有产物」，
 * 而会话里明明建了七个文件。所以第二类入列条件补上：**本轮新建/写入的可读文件**，
 * 路径在哪不重要，能不能打开才重要。代码文件仍然不算（它们属于「改动」）。
 */
const DELIVERABLE_EXTS = new Set([
  // 文档
  "md",
  "markdown",
  "txt",
  "html",
  "htm",
  "pdf",
  "csv",
  "xlsx",
  "xls",
  "docx",
  "doc",
  "pptx",
  "ppt",
  "key",
  "rtf",
  "odt",
  "ods",
  "odp",
  "epub",
  "numbers",
  "pages",
  // 图像与设计源文件
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "svg",
  "avif",
  "psd",
  "ai",
  "sketch",
  "fig",
  "xd",
  // 音视频
  "mp4",
  "mov",
  "webm",
  "m4v",
  "mp3",
  "wav",
  "m4a",
  "flac",
  "aac",
  "ogg",
  // 归档与安装包：`zip` 这种是「拿到就能用」的成品，交付属性比任何 md 都强
  "zip",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "7z",
  "rar",
  "dmg",
  "pkg",
  "exe",
  "msi",
  "apk",
  "deb",
  "rpm",
  "iso",
  "appimage",
  // 脚本：写出来就是给别人跑的，不该躲在「改动」里
  "sh",
  "bash",
  "zsh",
  "fish",
  "bat",
  "cmd",
  "ps1",
  "psm1",
  "vbs",
  "pl",
  "command",
  // 字幕 / 字体 / 数据
  "srt",
  "vtt",
  "ass",
  "lrc",
  "ttf",
  "otf",
  "woff",
  "woff2",
  "sql",
  "db",
  "sqlite",
  "ipynb",
]);

/** 文档类：除媒体、计划之外的「一样东西」，剩下的都归「其他」。 */
const DOC_EXTS = new Set([
  "md",
  "markdown",
  "txt",
  "html",
  "htm",
  "pdf",
  "csv",
  "xlsx",
  "xls",
  "docx",
  "doc",
  "pptx",
  "ppt",
  "key",
  "rtf",
  "odt",
  "ods",
  "odp",
  "epub",
  "numbers",
  "pages",
]);

export function isDeliverablePath(path: string): boolean {
  const name = fileBasename(path);
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return false;
  return DELIVERABLE_EXTS.has(name.slice(dot + 1).toLowerCase());
}

/**
 * shell 命令参数里写到的可交付路径。
 *
 * `touch samples/a.mp4 samples/b.pptx` 这种一次性建一堆文件的做法，既不经过写盘工具，
 * daemon 也可能因为文件是 0 字节而不报 `FilesChanged`——不靠这条，面板就又空了。
 * 只认无通配符、无变量展开的带目录参数：`*.mp4` `$OUT` 这种拼出来的路径不能当真。
 */
function pathsInShellCommand(argumentsJson: string): string[] {
  let cmd = "";
  try {
    const args = JSON.parse(argumentsJson) as { command?: unknown; cmd?: unknown };
    if (typeof args.command === "string") cmd = args.command;
    else if (typeof args.cmd === "string") cmd = args.cmd;
  } catch {
    return [];
  }
  if (!cmd) return [];
  const out: string[] = [];
  for (const raw of cmd.split(/\s+/)) {
    const tok = raw.replace(/^["']+|["']+$/g, "").replace(/^\.\//, "");
    if (!tok || tok.startsWith("-") || /[*?$`<>|&;()]/.test(tok)) continue;
    if (!/^[\w./-]+$/.test(tok) || !tok.includes("/")) continue;
    if (!isDeliverablePath(tok)) continue;
    if (!out.includes(tok)) out.push(tok);
  }
  return out;
}

/** `FilesChanged` 里的路径→产物行；删掉的不算交付，噪音目录不看。 */
function changeArtifact(path: string, runId: string): RunArtifact | null {
  const rel = path.replace(/^(\.\/)+/, "").replace(/\\/g, "/");
  // 不要在这里排掉 `产物/`：`ffmpeg -i … 产物/a.mp4`、cp 落盘只会在 `changes` 里留痕，
  // 写盘工具通道根本没见过这个路径。去重交给调用点的 `seenPaths`。
  if (!rel || isNoisyPath(rel) || isPlanArchivePath(rel)) return null;
  if (!isDeliverablePath(rel)) return null;
  return {
    id: `change-${rel}`,
    badge: artifactBadge(rel),
    name: fileBasename(rel),
    path: rel,
    media: artifactMediaOf(rel),
    runId: runId || undefined,
  };
}

/**
 * 时间线 → 产物清单（一轮）。
 *
 * 两类入列：
 * - 计划归档（`PlanProposed` 落盘的 markdown）：本轮唯一非工具写盘的交付物；
 * - 写进 `产物/` 的写盘工具结果（mp4 / pptx / png …）：以前只进「文件变更」，列表里根本看不到。
 *
 * 同一个路径本轮写多次只留最后一次（last write wins）。
 */
export function resolveRunArtifacts(items: RunItem[], runId = "", changes: readonly FileChange[] = []): RunArtifact[] {
  const out: RunArtifact[] = [];
  const seenPaths = new Set<string>();
  for (const item of items) {
    const artifact = planArtifact(item, runId);
    if (!artifact) continue;
    if (artifact.path) {
      if (seenPaths.has(artifact.path)) continue;
      seenPaths.add(artifact.path);
    }
    out.push(artifact);
  }
  for (const entry of collectWriteToolEntries(items)) {
    if (entry.failed) continue;
    // `产物/` 下的无条件入列；其余看能不能直接打开——写盘工具写的 `.pptx`/`.mp4` 同样是交付。
    if (!isArtifactPath(entry.path) && !isDeliverablePath(entry.path)) continue;
    // 内部目录里的 html/png 是干活时的中间件，不是交付物：`.laji/scratch` 下建一个验证页
    // 不该占面板一格。只排前缀不排绝对路径——`/Users/…/out.mp4` 是用户指的产出，该进列表。
    if (!isArtifactPath(entry.path) && isUnderNoiseDir(entry.path)) continue;
    if (seenPaths.has(entry.path)) continue;
    seenPaths.add(entry.path);
    out.push({
      id: `file-${entry.path}`,
      badge: artifactBadge(entry.path),
      name: fileBasename(entry.path),
      path: entry.path,
      media: artifactMediaOf(entry.path),
      runId: runId || undefined,
    });
  }
  // 第二道口：daemon 的 `FilesChanged`。shell 里 `touch`/`ffmpeg` 落的盘不会经过写盘工具，
  // 只有这里是它们唯一的痕迹。
  for (const change of changes) {
    if (change.kind === "deleted") continue;
    const artifact = changeArtifact(change.path, runId);
    if (!artifact || seenPaths.has(artifact.path)) continue;
    seenPaths.add(artifact.path);
    out.push(artifact);
  }
  // 第三道口：shell 命令自己写的路径。`touch samples/a.mp4` 既不经过写盘工具，
  // 0 字节文件也可能不让 daemon 报 `FilesChanged`。
  for (const item of items) {
    if (item.kind !== "tool") continue;
    if (toolCategory(item.toolName) !== "shell") continue;
    if (item.state === "running" || item.state === "awaiting" || item.state === "failed") continue;
    for (const path of pathsInShellCommand(item.argumentsJson)) {
      if (seenPaths.has(path) || isNoisyPath(path) || isPlanArchivePath(path)) continue;
      seenPaths.add(path);
      out.push({
        id: `shell-${path}`,
        badge: artifactBadge(path),
        name: fileBasename(path),
        path,
        media: artifactMediaOf(path),
        runId: runId || undefined,
      });
    }
  }
  return out;
}

/**
 * 一次写盘（不限目录）：面板「改动过的文件」那一段的行。
 *
 * 与 `RunArtifact` 分开是因为两者回答不同问题：交付物问「成品在哪」——只在 `产物/`
 * 下有；文件问「这一轮动过什么」——任何路径都算，但必须去掉噪音（工具落盘、依赖、
 * 构建产物）。同一个路径可以同时出现在两段，这是有意的。
 */
export interface RunFile {
  path: string;
  name: string;
  /** 所在目录（末尾带 `/`），行里只当弱化的副标。 */
  dir: string;
  badge: string;
  media: ArtifactMedia;
  runId?: string;
  /** 最后一次写它的工具，用来在那行上区分「新建」和「补丁」。 */
  toolName: string;
  /** 这一轮对它做了什么：新建、改、删、改名。行首那个符号就是它。 */
  kind: "created" | "modified" | "deleted" | "renamed";
  failed: boolean;
}

/** 噪音：这些目录里的写入不是人来读的东西。 */
const NOISE_PREFIXES = [".laji/", ".git/", "node_modules/", "dist/", ".next/"];

/** 每段最多列多少行——面板是清单不是归档，超过就不值得逐行看。 */
export const RUN_FILES_LIMIT = 40;

export function isNoisyPath(path: string): boolean {
  const rel = path.replace(/^(\.\/)+/, "").replace(/\\/g, "/");
  if (!rel || rel.startsWith("/")) return true;
  return isUnderNoiseDir(rel);
}

/** 只判内部目录前缀，不碰绝对/相对：写盘通道里的绝对路径是正常产出，只有内部目录该丢。 */
export function isUnderNoiseDir(path: string): boolean {
  const rel = path.replace(/^(\.\/)+/, "").replace(/\\/g, "/");
  if (rel.startsWith(".laji/artifacts/") || rel.startsWith(".laji/plans/")) {
    return false;
  }
  return NOISE_PREFIXES.some((p) => rel.startsWith(p));
}

/** `packages/laji-ui/src/components/x.tsx` → `components/`；只看末级，行里不抢宽度。 */
function dirOf(path: string): string {
  const full = dirOfPath(path);
  return full ? `${full.slice(full.lastIndexOf("/") + 1)}/` : "";
}

/** 全路径父目录：`产物/方案.pptx` → `产物`；没有父目录就空串（用于「在文件管理器中显示产物目录」）。 */
export function dirOfPath(path: string): string {
  const rel = path.replace(/^(\.\/)+/, "").replace(/\\/g, "/");
  const cut = rel.lastIndexOf("/");
  return cut > 0 ? rel.slice(0, cut) : "";
}

/** 目录副标：`../../../apps/x/static/splash` → `static/splash`。
 *  `..` 不沾级数、只留末两级——一行副标要能读完，不能把相对路径原样摊出来。 */
export function shortDirOfPath(path: string): string {
  const parts = dirOfPath(path)
    .split("/")
    .filter((s) => s && s !== "." && s !== "..");
  return parts.slice(-2).join("/");
}

/** 时间线 → 改动文件清单（一轮）。`产物/` 下的已经在上段，这里不重复。 */
export function resolveRunFiles(items: RunItem[], runId = "", changes: readonly FileChange[] = []): RunFile[] {
  const out: RunFile[] = [];
  const seen = new Set<string>();
  // FilesChanged 带的是服务端算好的权威结论（它看得见 shell 落盘）；工具名只能猜。
  const authoritative = new Map<string, RunFile["kind"]>();
  for (const change of changes) {
    const key = change.path.replace(/^(\.\/)+/, "").replace(/\\/g, "/");
    if (key) authoritative.set(key, changeKindOf(change.kind));
  }
  for (const entry of collectWriteToolEntries(items)) {
    if (isNoisyPath(entry.path) || isArtifactPath(entry.path) || isPlanArchivePath(entry.path)) continue;
    // 能直接读/看的已经在「产物」段，这里不再列一份（否则一个 md 同时出现在两段）。
    if (isDeliverablePath(entry.path)) continue;
    seen.add(entry.path);
    out.push({
      path: entry.path,
      name: fileBasename(entry.path),
      dir: dirOf(entry.path),
      badge: artifactBadge(entry.path),
      media: artifactMediaOf(entry.path),
      runId: runId || undefined,
      toolName: entry.toolName,
      kind: authoritative.get(entry.path) ?? kindOfWriteTool(entry.toolName),
      failed: entry.failed,
    });
  }
  // shell 落盘（`touch` / `ffmpeg -o` / `cp`）不会经过写盘工具，只有 `FilesChanged` 记得。
  for (const change of changes) {
    const path = change.path.replace(/^(\.\/)+/, "").replace(/\\/g, "/");
    if (!path || seen.has(path)) continue;
    // 删除不删行："上一层又把它删了"也是这一轮干过的事，只是产物段不再拿它当东西。
    if (isNoisyPath(path)) continue;
    if (change.kind !== "deleted" && (isArtifactPath(path) || isPlanArchivePath(path))) continue;
    if (change.kind !== "deleted" && isDeliverablePath(path)) continue;
    seen.add(path);
    out.push({
      path,
      name: fileBasename(path),
      dir: dirOf(path),
      badge: artifactBadge(path),
      media: artifactMediaOf(path),
      runId: runId || undefined,
      toolName: change.kind,
      kind: changeKindOf(change.kind),
      failed: false,
    });
  }
  return out;
}

/** 写盘工具 → 它对文件做了什么。`write_file` 写出新文件是常态；补丁类一定是改。 */
function kindOfWriteTool(toolName: string): RunFile["kind"] {
  const name = toolName.replace(/^builtin:/, "");
  if (name === "write_file") return "created";
  if (name === "delete_file") return "deleted";
  return "modified";
}

function changeKindOf(kind: FileChange["kind"]): RunFile["kind"] {
  switch (kind) {
    case "created":
      return "created";
    case "deleted":
      return "deleted";
    case "renamed":
      return "renamed";
    default:
      return "modified";
  }
}

/** 会话级改动文件：按 path 去重，最近写过的排在前面。 */
export function mergeSessionFiles(
  runs: readonly { runId: string; items: readonly RunItem[]; changes?: readonly FileChange[] }[],
): RunFile[] {
  const byPath = new Map<string, { file: RunFile; seq: number }>();
  let seq = 0;
  for (const run of runs) {
    for (const file of resolveRunFiles([...run.items], run.runId, run.changes ?? [])) {
      byPath.set(file.path, { file, seq: ++seq });
    }
  }
  return [...byPath.values()]
    .sort((a, b) => b.seq - a.seq)
    .slice(0, RUN_FILES_LIMIT)
    .map((e) => e.file);
}

function planArtifact(item: RunItem, runId: string): RunArtifact | null {
  if (item.kind !== "plan") return null;
  const plan = item as PlanItem;
  const path = plan.planPath ?? "";
  const title = parsePlanTitle(plan.planMarkdown);
  return {
    id: `plan-${plan.id}`,
    badge: "PLAN",
    name: path ? fileBasename(path) : (title ?? plan.callId),
    path,
    media: "doc",
    runId: runId || undefined,
    plan: { callId: plan.callId, title: title ?? fileBasename(path), markdown: plan.planMarkdown },
  };
}

/** 会话级产物：把多轮合并成一份账本。 */
function mergeKey(artifact: RunArtifact): string {
  return artifact.path || artifact.id;
}

/** 路径终态：每个路径最后被怎么动过。
 *
 * 面板回答的是「现在还有什么」，不是「曾经交出过什么」。所以一个路径若最后一次变更是
 * `deleted`（或作为 `renamed` 的 `previousPath` 被改名掉），它就不该再占一格——否则用户看到
 * 的是一个点开就会失败的文件。runs 是旧→新，后写的覆盖先写的。
 */
function lastKindOfPaths(runs: readonly { changes?: readonly FileChange[] }[]): Map<string, FileChangeKind> {
  const last = new Map<string, FileChangeKind>();
  const put = (path: string, kind: FileChangeKind) => {
    const norm = path.replace(/^(\.\/)+/, "").replace(/\\/g, "/");
    if (norm) last.set(norm, kind);
  };
  for (const run of runs) {
    for (const change of run.changes ?? []) {
      if (change.kind === "deleted") {
        put(change.path, "deleted");
      } else if (change.kind === "renamed") {
        // 改名：旧名字等于消失，新名字视为改过。
        if (change.previousPath) put(change.previousPath, "deleted");
        put(change.path, "modified");
      } else if (change.kind === "created" || change.kind === "modified") {
        put(change.path, change.kind);
      }
    }
  }
  return last;
}

/** 只剩终态的场景：这些路径最后都被删了。 */
function deadPaths(runs: readonly { changes?: readonly FileChange[] }[]): Set<string> {
  const dead = new Set<string>();
  for (const [path, kind] of lastKindOfPaths(runs)) if (kind === "deleted") dead.add(path);
  return dead;
}

/** 被剔除的产物：当过产物、但最后被删掉了。面板不显示它们，只在底部报一个数。 */
export function removedArtifactPaths(
  runs: readonly {
    runId: string;
    items: readonly RunItem[];
    changes?: readonly FileChange[];
  }[],
): string[] {
  const dead = deadPaths(runs);
  if (dead.size === 0) return [];
  const out: string[] = [];
  for (const run of runs) {
    for (const artifact of resolveRunArtifacts([...run.items], run.runId, run.changes ?? [])) {
      const key = mergeKey(artifact);
      if (!dead.has(key) || out.includes(key)) continue;
      out.push(key);
    }
  }
  return out;
}

/** 按路径终态剔掉已经不存在的东西。会话级分组与「这一轮」都要过这一道：
 *  否则用户在旧轮次里看到的还是那个后来被删掉的格子。 */
export function keepLiveArtifacts(
  artifacts: readonly RunArtifact[],
  runs: readonly { changes?: readonly FileChange[] }[],
): RunArtifact[] {
  const dead = deadPaths(runs);
  if (dead.size === 0) return [...artifacts];
  return artifacts.filter((a) => !dead.has(mergeKey(a)));
}

/**
 * 会话级产物账本：多轮合并，同一路径只留最新一次写入。
 *
 * 文件归属是会话的——第二轮重渲同一个 mp4 不是两个产物。键用 `path`，值记住最后写它的 `runId`，
 * 新的一轮排在前面，同一轮内部按发生顺序（`groupSessionArtifacts` 负责分组）。
 *
 * 入参必须是**完整**的 run 列表：时间线为了首帧预算会裁掉老行，拿裁过的切片合并会让早期产物凭空消失。
 */
export function mergeSessionArtifacts(
  runs: readonly { runId: string; items: readonly RunItem[]; changes?: readonly FileChange[] }[],
): RunArtifact[] {
  return groupSessionArtifacts(runs).flatMap((g) => g.artifacts);
}

/** 会话档的一个轮次分组：先回答「这是哪次对话交的」，再回答「交了些什么」。 */
export interface ArtifactGroup {
  runId: string;
  /** 这一轮用户说的话（首行截断）；取不到就用第一条产物的名字。 */
  title: string;
  createdAtMs: number;
  artifacts: RunArtifact[];
}

/** 分组标题长度：再长就断在半个词上，不如早断。 */
const GROUP_TITLE_MAX = 20;

/** 用户输入 → 分组标题：去掉 markdown 装饰、只留第一行有内容的那行。 */
function promptTitle(prompt: string): string {
  const line = prompt
    .split(/\r?\n/)
    .map((s) => s.replace(/^[#>*\-\s]+/, "").trim())
    .find(Boolean);
  if (!line) return "";
  return line.length > GROUP_TITLE_MAX ? `${line.slice(0, GROUP_TITLE_MAX)}…` : line;
}

/** 产物类型维度：与「哪一轮」正交——轮次回答"什么时候交的"，它回答"东西在哪"。
 *
 *  `other` 是兜底档：归档包、脚本、字幕、字体、数据文件都落在里面。
 *  以前这些直接不进列表，用户把 zip 打包好了也只能去文件树里翻。
 */
export type ArtifactFilter = "all" | "media" | "plan" | "doc" | "other" | "files";

/** 单一产物落在哪一档。计数与筛选共用它，避免「徽章写着 3、点进去只有 2」。 */
export function artifactSectionOf(artifact: RunArtifact): Exclude<ArtifactFilter, "all" | "files"> {
  const media = artifact.media;
  if (media === "video" || media === "image" || media === "audio") return "media";
  if (artifact.plan) return "plan";
  const ext = extOfName(fileBasename(artifact.path || artifact.name));
  return DOC_EXTS.has(ext) ? "doc" : "other";
}

/** 单一产物是否属于该分类。“files”不是产物分类（改动走 `RunFile`），这里返回 false。 */
export function matchArtifactFilter(artifact: RunArtifact, filter: ArtifactFilter): boolean {
  if (filter === "all") return true;
  if (filter === "files") return false;
  return artifactSectionOf(artifact) === filter;
}

/** 会话档 → 按轮次分组的产物。
 *
 * 与 `mergeSessionArtifacts` 同一份账本，只是**保留分组信息**：跨轮重渲的同一个文件只算一次，
 * 归属最后写它的那一轮（所以时间轴上不会出现两格同名视频）。新的一轮排在前面。
 */
export function groupSessionArtifacts(
  runs: readonly {
    runId: string;
    items: readonly RunItem[];
    changes?: readonly FileChange[];
    prompt?: string;
    createdAtMs?: number;
  }[],
): ArtifactGroup[] {
  const seen = new Set<string>();
  const dead = deadPaths(runs);
  const groups: ArtifactGroup[] = [];
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const run = runs[i];
    if (!run) continue;
    const artifacts: RunArtifact[] = [];
    for (const artifact of resolveRunArtifacts([...run.items], run.runId, run.changes ?? [])) {
      const key = mergeKey(artifact);
      if (dead.has(key) || seen.has(key)) continue;
      seen.add(key);
      artifacts.push(artifact);
    }
    if (artifacts.length === 0) continue;
    groups.push({
      runId: run.runId,
      title: promptTitle(run.prompt ?? "") || artifacts[0]?.name || "",
      createdAtMs: run.createdAtMs ?? 0,
      artifacts,
    });
  }
  return groups;
}

/** 账本只需要这几项：run 的身份、它的行、文件变更。 */
export interface LedgerRun {
  runId: string;
  parentRunId?: string | null;
  /** 子智能体跑出来的 run：它有自己的 items，但不是「一轮对话」。 */
  subagent?: boolean;
  items: readonly RunItem[];
  changes?: readonly FileChange[];
  prompt?: string;
  createdAtMs?: number;
}

/**
 * 产物归到哪一轮。子智能体的 run 沿 `parentRunId` 往上走，直到碰上真正的对话轮次。
 */
export function artifactOwnerRunId(
  runs: readonly { runId: string; parentRunId?: string | null; subagent?: boolean }[],
  runId: string,
): string {
  const byId = new Map(runs.map((r) => [r.runId, r]));
  const seen = new Set<string>();
  let current = byId.get(runId);
  if (!current) return runId;
  while (current.subagent && current.parentRunId && !seen.has(current.runId)) {
    seen.add(current.runId);
    const parent = byId.get(current.parentRunId);
    if (!parent) break;
    current = parent;
  }
  return current.runId;
}

/**
 * 把子智能体的 run 按 `parentRunId` 递归折回发起它的那一轮。
 *
 * 子 run 的写盘调用记在它自己的 items 上：不折的话，屏幕上写着「design.md 已写好」，右栏
 * 却说「这一轮没有产物」——因为「这一轮」只看父 run 的 items，而分组又会拿子任务正文给它们
 * 单开一组。折叠之后，一轮的结果就是它自己和子树里所有 run 的结果之和。
 *
 * items 按「自己在前、后代在后」拼：`resolveRunArtifacts` 同路径后者胜，于是在子智能体交回
 * 之后父 run 再重写同一个文件时，父写的那份成为最终产物。
 */
export function foldSubagentRuns<T extends LedgerRun>(runs: readonly T[]): T[] {
  if (!runs.some((run) => run.subagent)) return [...runs];

  /** 深度优先的后代（同层按 runs 的原始顺序），`seen` 防环。 */
  const descendants = (runId: string, seen: Set<string>): T[] => {
    const out: T[] = [];
    for (const run of runs) {
      if (run.parentRunId !== runId || !run.subagent || seen.has(run.runId)) continue;
      seen.add(run.runId);
      out.push(run, ...descendants(run.runId, seen));
    }
    return out;
  };

  const out: T[] = [];
  for (const run of runs) {
    if (run.subagent) continue;
    const subtree = descendants(run.runId, new Set([run.runId]));
    if (subtree.length === 0) {
      out.push(run);
      continue;
    }
    out.push({
      ...run,
      items: [...run.items, ...subtree.flatMap((child) => [...child.items])],
      changes: [...(run.changes ?? []), ...subtree.flatMap((child) => [...(child.changes ?? [])])],
    });
  }
  return out;
}
