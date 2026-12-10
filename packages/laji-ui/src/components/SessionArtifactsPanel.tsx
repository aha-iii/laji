import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { copyImageFromUrl } from "../image-actions";
import { useI18n } from "../i18n";
import type { RunArtifact, RunFile } from "../run-artifacts";
import {
  artifactBadge,
  artifactMediaOf,
  artifactOwnerRunId,
  artifactSectionOf,
  foldSubagentRuns,
  groupSessionArtifacts,
  keepLiveArtifacts,
  matchArtifactFilter,
  mergeSessionFiles,
  resolveRunArtifacts,
  resolveRunFiles,
  shortDirOfPath,
} from "../run-artifacts";
import type { ArtifactFilter } from "../run-artifacts";
import {
  collectSessionBackgroundTasks,
  collectSessionResources,
  collectSessionSubagents,
} from "../session-context-model";
import { SessionContextSections } from "./SessionContextSections";
import type { RunView } from "@laji/client-core/shared/model";

interface Props {
  /** 会话内的全部轮次（完整 `run.items`）。 */
  runs: readonly RunView[];
  /** 「这一轮」那一档默认落在哪一轮；不传则取最后一轮。 */
  currentRun?: RunView | null;
  /** 工作区相对路径 → 可播/可看的 URL（桌面端传 studioMediaUrl）；不传就只画角标。 */
  mediaSrc?: (rel: string) => string;
  onOpenFile?: (path: string) => void;
  onOpenPlan?: (payload: { callId: string; title: string; markdown: string; runId?: string }) => void;
  /** 在系统文件管理器里定位一个工作区相对路径；不传就藏掉所有「在文件管理器中显示」。 */
  onRevealPath?: (rel: string) => void;
  /** 打开时的分类；不传就是「全部」。右栏复用上次选择时从这里给初始值。 */
  initialFilter?: ArtifactFilter;
  /** 产物卡左键：**一律弹预览层**（图片 / mp4 / 音频 / md / html / pdf / 源码），
   *  「打开文件」只留给右键菜单——左键是「先看一眼」，不能顺手把人带进编辑器。 */
  onPreviewArtifact?: (artifact: RunArtifact) => void;
  /** 点产物页里的子智能体行：打开那个子会话（不传则退回定位到父轮）。 */
  onOpenSubagent?: (childRunId: string) => void;
  /** 点产物页里某一轮的分组头：在会话里定位到那一轮，宿主顺手把「本次任务」切到它。 */
  onLocateRun?: (runId: string) => void;
  /** 交给系统默认浏览器/关联程序看：html、pdf 这些在应用内打开只会进编辑器。 */
  onOpenInBrowser?: (rel: string) => void;
  /** 「查看差异」：和主工作台的文件变更卡走同一条基线（checkpoint / git）。 */
  onOpenDiffFile?: (rel: string) => void;
  /** 「查看简介」要的文件事实。读不到就返回 null，简介里省掉那一行。 */
  onFileInfo?: (rel: string) => Promise<{ sizeBytes: number } | null>;
  /** 把工作区相对路径换成能在访达/终端里直接用的绝对路径。不传就退回相对路径。 */
  onResolvePath?: (rel: string) => Promise<string | null>;
  /** 位图→系统剪贴板。在渲染层写（主进程 clipboard 没有 writeImage）。 */
  /** 「下载图片」：弹原生另存框，拷一份到用户选的位置。 */
  onSaveImage?: (rel: string) => void;
  /** 即时提示（复制失败之类），没有就静默。 */
  onNotify?: (message: string) => void;
  onClose: () => void;
}

/** 简介浮层的事实：文件系统给的（大小）+ 元素自报的（分辨率、时长）。 */
interface ArtifactInfoView {
  artifact: RunArtifact;
  sizeBytes?: number;
  dims?: string;
  /** 绝对路径：相对路径只在工作区里成立，用户要拿去终端/访达里用时得是完整的。 */
  absPath?: string;
  /** 异步项已经问完了（包括问不到的），用来避免「正在读…」一直挂着。 */
  settled: boolean;
}

type Scope = "session" | "turn";

/** 卡片右侧的图标：预览 / 打开 / 定位。产物卡紧到一行，动作只能委屈成图标，靠 title 与 aria-label 补齐语义。 */
const ICON = {
  preview: ["M2.5 12S6 5.9 12 5.9 21.5 12 21.5 12 18 18.1 12 18.1 2.5 12 2.5 12Z", "M12 14.6a2.6 2.6 0 1 0 0-5.2 2.6 2.6 0 0 0 0 5.2"],
  open: ["M13 4.5h6.5V11", "M19.2 4.8 11 13", "M17 14.6v3.9a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5V8.5A1.5 1.5 0 0 1 6 7h3.9"],
  reveal: ["M3.5 7.5A1.5 1.5 0 0 1 5 6h3.6l2 2H19a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5Z"],
  close: ["M6.5 6.5l11 11", "M17.5 6.5l-11 11"],
} as const;

/** 类型块配色：按 badge 前缀分档，pptx 红橙、pdf 红、表格绿、计划蓝紫。 */
function docTone(badge: string): { id: string; label: string } {
  const b = badge.toUpperCase();
  if (b.startsWith("PPT")) return { id: "ppt", label: "PPT" };
  if (b.startsWith("PDF")) return { id: "pdf", label: "PDF" };
  if (b.startsWith("XLS") || b.startsWith("CSV")) return { id: "xls", label: "XLS" };
  if (b.startsWith("PLAN")) return { id: "plan", label: "PLAN" };
  if (b.startsWith("MD") || b.startsWith("MARKDOWN")) return { id: "md", label: "MD" };
  if (b.startsWith("MP3") || b.startsWith("WAV") || b.startsWith("M4A")) return { id: "audio", label: "AUD" };
  // 归档包/安装包单独一档：它们跟 md 放在同一列里就是两种东西（一个能读、一个只能装）。
  if (/^(ZIP|TAR|GZ|TGZ|BZ2|XZ|7Z|RAR|DMG|PKG|EXE|MSI|APK|ISO|DEB|RPM)$/.test(b)) {
    return { id: "archive", label: b.slice(0, 3) };
  }
  // 代码文件单独一档：编码会话里“改动”占绝大多数，全灰色会扫不动。
  if (/^(TSX?|JSX?|CSS|SCSS|LESS|PY|RS|GO|RB|JAVA|KT|C|CPP|H|SH|JSON|YA?ML|TOML|HTML?)$/.test(b)) {
    return { id: "code", label: b.slice(0, 3) };
  }
  return { id: "doc", label: b.slice(0, 4) || "DOC" };
}

function isMedia(artifact: RunArtifact): boolean {
  return artifact.media === "video" || artifact.media === "image" || artifact.media === "audio";
}

/** 能就地展开预览的只有三种媒体；md / pdf / pptx 一律交给编辑器打开，
 *  否则卡片里会拿 `<img>` 去装 markdown，直接变成破图。 */
function previewable(artifact: RunArtifact): boolean {
  return artifact.media === "video" || artifact.media === "image" || artifact.media === "audio";
}

/** 能交给浏览器的几种：html/pdf/svg 在应用里打开只会进编辑器，用户要的是看完的渲染结果。 */
function browserOpenable(path: string | undefined): boolean {
  return Boolean(path && /\.(html?|pdf|svg)$/i.test(path));
}

/** 简介里的文件大小：只求一眼看得出量级，不追精确到字节。 */
function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function artifactKey(artifact: RunArtifact): string {
  return `${artifact.id}-${artifact.runId ?? ""}`;
}

/** `42.6` → `0:42`；拿不到时长就空串，不占那 4 个字符的宽度。 */

/** 变更行也要能用同一套菜单：它只认路径、徽标和「还在不在」。 */
function fileArtifact(file: RunFile): RunArtifact {
  return {
    id: `file-${file.path}`,
    path: file.path,
    name: file.name,
    badge: file.badge,
    media: file.media,
    runId: file.runId,
  };
}

/** 复制路径：剪贴板被拒就算了，不为此弹错误打断阅读。 */
function copyToClipboard(text: string) {
  void navigator.clipboard?.writeText(text).catch(() => undefined);
}

/** 顶层目录（`apps/laji-agent/x.ts` → `apps`）；根目录下的文件返回空串。 */
function topBucketOfPath(path: string): string {
  const norm = path.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  const i = norm.indexOf("/");
  return i > 0 ? norm.slice(0, i) : "";
}

/** `42.6` → `0:42`；拿不到时长就空串，不占那 4 个字符的宽度。 */
function fmtDuration(sec: number | undefined): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return "";
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** 轮次时间：今天给 `14:11`，跨天必须带日期——只写 `22:44` 分不出是昨晚还是前天。 */
function fmtWhen(ms: number, yesterdayLabel: string): string {
  if (!ms) return "";
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const now = new Date();
  // 按日历日算差，不用 `-86400000`：夏令时那天减一天不正好是一个自然日。
  const dayStart = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((dayStart(now) - dayStart(d)) / 86_400_000);
  if (days <= 0) return hm;
  if (days === 1) return `${yesterdayLabel} ${hm}`;
  const md = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}-${md}`;
}

/** 一分钟内交的东西就叫「刚刚」，比一个跟现在一样的时间戳更好认。 */
const JUST_NOW_MS = 60_000;

/** 顺序即信息优先级：先证明有东西，再按可交付程度分。`as const` 让 label 保留字面量，
 *  否则 `t(label)` 接不住强类型的文案键。 */
const FILTERS = [
  { id: "all", label: "artifacts.filter.all" },
  { id: "media", label: "artifacts.filter.media" },
  { id: "plan", label: "artifacts.filter.plan" },
  { id: "doc", label: "artifacts.filter.doc" },
  { id: "other", label: "artifacts.filter.other" },
  { id: "files", label: "artifacts.filter.files" },
] as const satisfies readonly { id: ArtifactFilter; label: string }[];

/**
 * 会话产物页签：不自己造外壳，直接用右栏通知中心那一套（`nd-nc-*`）。
 * 同一个栏位、同一张卡形状、同一套按钮行——打开它就是把右栏从「通知」切到「产物」，
 * 不是另开一层浮窗盖住聊天。
 */
export function SessionArtifactsPanel({
  runs,
  currentRun,
  mediaSrc,
  onPreviewArtifact,
  onOpenFile,
  onOpenPlan,
  onRevealPath,
  initialFilter,
  onLocateRun,
  onOpenSubagent,
  onOpenInBrowser,
  onOpenDiffFile,
  onFileInfo,
  onResolvePath,
  onSaveImage,
  onNotify,
  onClose,
}: Props) {
  const { t } = useI18n();
  /** 默认看这一轮：打开产物面板的时机几乎总是刚跑完一件事，会话级的旧产物理应退到第二层。 */
  const [scope, setScope] = useState<Scope>("turn");
  /** 读者滞到另一轮，就是把「当前」换了个对象：范围跟着回到这一轮。
   *  显式选过「本次任务」又停在原地时不受影响；一换轮就重新跟随，
   *  否则右栏会一直摆着全量旧产物，和左边看着的那一轮对不上。 */
  const followKey = currentRun?.runId ?? null;
  const lastFollowKey = useRef<string | null>(null);
  useEffect(() => {
    if (lastFollowKey.current === followKey) return;
    const first = lastFollowKey.current === null;
    lastFollowKey.current = followKey;
    if (first) return;
    setScope("turn");
  }, [followKey]);
  const [filter, setFilter] = useState<ArtifactFilter>(initialFilter ?? "all");
  const [rangeOpen, setRangeOpen] = useState(false);
  /** 画廊里视频的时长：`<video>` 自己解码出来，不用为这个再跑一遭 ffprobe。 */
  const [durations, setDurations] = useState<Record<string, number>>({});
  /** 文件被外部删掉（清理 scratch、切分支）时 `mediaSrc` 照样给地址，但加载必然失败。
   *  记下来把 16:9 格子降级成一行「文件已不在」，而不是留一块灰板占半屏。 */
  const [broken, setBroken] = useState<Record<string, true>>({});
  const markBroken = (path: string) =>
    setBroken((prev) => (prev[path] ? prev : { ...prev, [path]: true }));
  /** 媒体帧已到：必须走 state。以前是直接 `classList.add("is-ready")`，但这个组件
   *  后面还会因为时长、删除、筛选重渲染——React 一刷 className 就把它抹掉，透明又回来。 */
  const [ready, setReady] = useState<Record<string, true>>({});
  const markReady = (path?: string) => {
    if (!path) return;
    setReady((prev) => (prev[path] ? prev : { ...prev, [path]: true }));
  };
  /** 右键菜单与其坐标：所有产物卡共用一份，同一时刻只开一个。 */
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    artifact: RunArtifact;
    gone?: boolean;
    /** 纯文本右键：只给一项「复制路径」，不去凑文件菜单。 */
    text?: string;
  } | null>(null);
  const [info, setInfo] = useState<ArtifactInfoView | null>(null);

  const ledgerRuns = useMemo(
    () =>
      // 子智能体的 run 先折回发起它的那一轮：它的写盘调用就在自己的 items 里，不折就既不在
      // 「这一轮」、也不是一条对话分组 —— 屏幕上说写好了，右栏说没有，两边都没错，就是看不到。
      foldSubagentRuns(
        runs.map((r) => ({
          runId: r.runId,
          parentRunId: r.parentRunId,
          subagent: r.subagent,
          items: r.items,
          changes: r.changes?.files ?? [],
          prompt: r.prompt,
          createdAtMs: r.createdAtMs,
        })),
      ),
    [runs],
  );

  const groups = useMemo(
    () =>
      // 会话档也要过剔除：`keepLiveArtifacts` 的约定是「会话级分组与这一轮都要过这一道」，
      // 否则面板一边列着那个文件、底部一边报「另有 N 个已被删除」。
      groupSessionArtifacts(ledgerRuns)
        .map((g) => ({ ...g, artifacts: keepLiveArtifacts(g.artifacts, ledgerRuns) }))
        .filter((g) => g.artifacts.length > 0),
    [ledgerRuns],
  );
  /** 最后一轮把某个东西删了就不再算产物：面板回答「现在还有什么」，一个点开就失败的文件不如不列。 */
  const sessionArtifacts = useMemo(() => groups.flatMap((g) => g.artifacts), [groups]);
  const sessionFiles = useMemo(
    () => mergeSessionFiles(ledgerRuns.map((r) => ({ runId: r.runId, items: r.items, changes: r.changes ?? [] }))),
    [ledgerRuns],
  );
  /** 视图落在子智能体那一轮时，产物算到发起它的那一轮上。 */
  const turn = useMemo(() => {
    const target = currentRun ?? runs[runs.length - 1] ?? null;
    if (!target) return null;
    const owner = artifactOwnerRunId(runs, target.runId);
    return ledgerRuns.find((r) => r.runId === owner) ?? null;
  }, [currentRun, runs, ledgerRuns]);
  // 底部那三块是会话级的：资源、委派出去的子智能体、后台还在跑的任务。
  const resources = useMemo(() => collectSessionResources(runs), [runs]);
  const subagents = useMemo(() => collectSessionSubagents(runs), [runs]);
  const backgroundTasks = useMemo(() => collectSessionBackgroundTasks(runs), [runs]);
  const runArtifacts = useMemo<RunArtifact[]>(
    () => (turn ? keepLiveArtifacts(resolveRunArtifacts([...turn.items], turn.runId, turn.changes ?? []), ledgerRuns) : []),
    [turn, ledgerRuns],
  );
  const runFiles = useMemo<RunFile[]>(
    () => (turn ? resolveRunFiles([...turn.items], turn.runId, turn.changes ?? []) : []),
    [turn],
  );

  const list = scope === "turn" ? runArtifacts : sessionArtifacts;
  const files = scope === "turn" ? runFiles : sessionFiles;

  const media = useMemo(() => list.filter((a) => artifactSectionOf(a) === "media"), [list]);
  /** 有计划文件的那几个先拎出来：它们才是「这次会话交付了什么」的答案，不该和临时文件混在一列。 */
  const deliverables = useMemo(() => list.filter((a) => artifactSectionOf(a) === "plan"), [list]);
  const docs = useMemo(() => list.filter((a) => artifactSectionOf(a) === "doc"), [list]);
  /** 归档包、脚本、字幕、字体：确实交付了，但没有能「读」的正文，所以单独一段。 */
  const others = useMemo(() => list.filter((a) => artifactSectionOf(a) === "other"), [list]);
  const total = list.length + files.length;

  /** 当前分类下还剩的产物；分组那一层再剔一遍空组——否则选了「媒体」会留下一排只有标题的空段。 */
  const shown = useMemo(() => list.filter((a) => matchArtifactFilter(a, filter)), [list, filter]);
  const visibleGroups = useMemo(
    () =>
      groups
        .map((group) => ({ ...group, artifacts: group.artifacts.filter((a) => matchArtifactFilter(a, filter)) }))
        .filter((group) => group.artifacts.length > 0),
    [groups, filter],
  );

  /** 计数与筛选同一套判定：`artifactSectionOf` 说归哪档，这里就加哪档。 */
  const filterCounts = useMemo(() => {
    const out: Record<ArtifactFilter, number> = {
      all: list.length + files.length,
      media: 0,
      plan: 0,
      doc: 0,
      other: 0,
      files: files.length,
    };
    for (const artifact of list) out[artifactSectionOf(artifact)] += 1;
    return out;
  }, [list, files]);
  const showFiles = filter === "all" || filter === "files";
  const shownCount = filter === "files" ? files.length : filter === "all" ? shown.length + files.length : shown.length;

  const counts = useMemo(
    () => ({
      session: sessionArtifacts.length + sessionFiles.length,
      turn: runArtifacts.length + runFiles.length,
    }),
    [sessionArtifacts.length, runArtifacts.length, sessionFiles.length, runFiles.length],
  );

  // 点外面收起范围下拉。
  useEffect(() => {
    if (!rangeOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el?.closest(".nd-nc-scope")) setRangeOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [rangeOpen]);

  // Esc 关浮层：两层从浅到深，先收菜单，再收简介。预览弹层自己管 Esc。
  useEffect(() => {
    if (!menu && !info) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (menu) {
        setMenu(null);
        return;
      }
      setInfo(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menu, info]);

  /** 打开文件：**只有右键菜单的「打开」走这里**。卡片左键不会碰到它。 */
  const open = (artifact: RunArtifact) => {
    if (artifact.plan && onOpenPlan) {
      onOpenPlan({ ...artifact.plan, runId: artifact.runId });
      return;
    }
    if (!artifact.path) return;
    if (onOpenFile) onOpenFile(artifact.path);
  };

  /** 预览：**所有产物共用一层**。媒体播、md 排版、html 渲染、pdf 翻页、源码尤文本，
   *  同一个弹框按类型换内容；「打开文件」留在右键菜单里，左键不把人带进编辑器。
   *  宿主没接预览能力时退回旧语义（能开就开），不至于点了没反应。 */
  const preview = (artifact: RunArtifact) => {
    if (broken[artifact.path ?? ""]) return;
    if (onPreviewArtifact) {
      onPreviewArtifact(artifact);
      return;
    }
    if (artifact.path || artifact.plan) open(artifact);
  };

  /** 简介：先把已经知道的摆上（名字、路径、类型），大小与分辨率随后补。 */
  const openInfo = (artifact: RunArtifact) => {
    setMenu(null);
    setInfo({ artifact, settled: false });
  };

  // 简介里两项异步事实：大小问文件系统，分辨率问元素自己（元素不报就留空，不编造）。
  useEffect(() => {
    const current = info;
    if (!current || current.settled) return;
    const { artifact } = current;
    const path = artifact.path;
    if (!path) {
      setInfo((prev) => (prev && prev.artifact.path === path ? { ...prev, settled: true } : prev));
      return;
    }
    let live = true;
    const src = mediaSrc?.(path);
    const dims =
      artifact.media === "image" && src
        ? new Promise<{ dims: string } | null>((resolve) => {
            const img = new Image();
            img.onload = () => resolve({ dims: `${img.naturalWidth}×${img.naturalHeight}` });
            img.onerror = () => resolve(null);
            img.src = src;
          })
        : Promise.resolve(null);
    const size = onFileInfo ? onFileInfo(path).catch(() => null) : Promise.resolve(null);
    const abs = onResolvePath ? onResolvePath(path).catch(() => null) : Promise.resolve(null);
    void Promise.all([size, dims, abs]).then(([sizeInfo, dimsInfo, absPath]) => {
      if (!live) return;
      setInfo((prev) =>
        prev && prev.artifact.path === path
          ? {
              ...prev,
              sizeBytes: sizeInfo?.sizeBytes,
              dims: dimsInfo?.dims,
              absPath: absPath ?? undefined,
              settled: true,
            }
          : prev,
      );
    });
    return () => {
      live = false;
    };
  }, [info, mediaSrc, onFileInfo, onResolvePath]);

  // 右键菜单没有「确定」按钮：点外面就该关，不能靠再点一次同一张卡。
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: PointerEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el?.closest(".nd-nc-menu")) setMenu(null);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [menu]);

  const iconBtn = (
    key: string,
    label: string,
    paths: readonly string[],
    onClick: () => void,
    primary = false,
    pressed = false,
  ) => (
    <button
      key={key}
      type="button"
      className={`nd-nc-art-act${primary ? " is-primary" : ""}`}
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <svg viewBox="0 0 24 24" aria-hidden>
        {paths.map((d) => (
          <path key={d} d={d} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        ))}
      </svg>
    </button>
  );

  /** 卡片右侧只留一个「预览」图标（所有类型都行）：打开与定位全部收回右键菜单，
   *  而且默认不占位（hover / 键盘聚焦才浮现），卡片才能压到一行高。 */
  const renderActions = (key: string, canPreview: boolean, artifact: RunArtifact) => {
    if (!canPreview) return null;
    return (
      <div className="nd-nc-art-acts">
        {iconBtn(
          "p",
          t("artifacts.preview"),
          ICON.preview,
          () => preview(artifact),
          false,
          false,
        )}
      </div>
    );
  };

  /** 一张产物卡：缩略 + 标题 + 一行来源（类型 · 路径）。整卡左键 = 弹一层预览
   *  （媒体播、文档读），右键才是打开/定位那套。 */
  const renderArtifact = (artifact: RunArtifact) => {
    const key = `${artifact.id}-${artifact.runId ?? ""}`;
    const mediaKind = isMedia(artifact);
    const src = artifact.path ? mediaSrc?.(artifact.path) : undefined;
    const isBroken = Boolean(artifact.path && broken[artifact.path]);
    /** 能预览 = 文件还在；文档不再因为「没有画面」而被拦在外面。 */
    const canPreview = Boolean(artifact.path || artifact.plan) && !isBroken;
    const tone = docTone(artifact.badge);
    const sub = artifact.path ? shortDirOfPath(artifact.path) : "";
    return (
      <div
        key={key}
        className={`nd-nc-card nd-nc-card--artifact${isBroken ? " is-gone" : ""}`}
        role={canPreview ? "button" : undefined}
        tabIndex={canPreview ? 0 : undefined}
        title={artifact.path || artifact.name}
        onClick={canPreview ? () => preview(artifact) : undefined}
        onKeyDown={(e) => {
          if (!canPreview || (e.key !== "Enter" && e.key !== " ")) return;
          e.preventDefault();
          preview(artifact);
        }}
        onContextMenu={(e) => {
          // 所有文件都能右键：卡片上的图标只是快捷方式，菜单才是完整那一套。
          if (!artifact.path) return;
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, artifact });
        }}
      >
        <span className="nd-nc-art-thumb">
          {isBroken ? (
            <span className="nd-nc-art-badge nd-nc-art-badge--media">∅</span>
          ) : artifact.media === "image" && src ? (
            <img src={src} alt="" loading="lazy" />
          ) : mediaKind ? (
            <span className="nd-nc-art-badge nd-nc-art-badge--media">
              {artifact.media === "video" ? "VID" : artifact.media === "audio" ? "AUD" : "IMG"}
            </span>
          ) : (
            <span className={`nd-nc-art-badge nd-nc-art-badge--${tone.id}`}>{tone.label}</span>
          )}
        </span>
        <div className="nd-nc-main">
          <span className="nd-nc-title">{artifact.name}</span>
          {isBroken ? (
            <span className="nd-nc-meta">{t("artifacts.missing")}</span>
          ) : mediaKind ? null : (
            /* 媒体只剩文件名：类型在左边烽标里已经写过一遍，目录又只是重复名字里的信息。 */
            <span className="nd-nc-meta">{`${artifact.badge}${sub ? ` · ${sub}` : ""}`}</span>
          )}
        </div>
        {isBroken ? null : renderActions(key, canPreview, artifact)}
      </div>
    );
  };

  /** 画廊格子：真实首帧（图片直读、视频首帧自解码）+ 类型/时长角标。点一下弹层播。 */
  const renderTile = (artifact: RunArtifact) => {
    const key = artifactKey(artifact);
    const src = artifact.path ? mediaSrc?.(artifact.path) : undefined;
    const tone = docTone(artifact.badge);
    const dur = fmtDuration(artifact.path ? durations[artifact.path] : undefined);
    const canExpand = previewable(artifact) && Boolean(src);
    const isBroken = Boolean(artifact.path && broken[artifact.path]);
    return (
      <button
        key={key}
        type="button"
        className={`nd-nc-tile${isBroken ? " is-broken" : ""}`}
        title={artifact.path || artifact.name}
        onClick={canExpand ? () => preview(artifact) : undefined}
        onContextMenu={(e) => {
          if (!artifact.path) return;
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, artifact });
        }}
      >
        <span className="nd-nc-tile-shot">
          {/* 角标是兜底：媒体元素没赶上首帧（或根本读不出来）时，至少还知道这是什么东西。 */}
          <span className={`nd-nc-tile-badge nd-nc-art-badge--${tone.id}`}>
            {isBroken ? t("artifacts.missing") : tone.label}
          </span>
          {artifact.media === "image" && src ? (
            <img
              className={artifact.path && ready[artifact.path] ? "is-ready" : undefined}
              src={src}
              alt=""
              loading="lazy"
              onLoad={() => markReady(artifact.path)}
              onError={() => artifact.path && markBroken(artifact.path)}
            />
          ) : null}
          {artifact.media === "video" && src ? (
            /* preload 必须 auto：只取元数据时，seek 过去的帧没有解码，格子里会是一片空白。 */
            <video
              className={artifact.path && ready[artifact.path] ? "is-ready" : undefined}
              src={src}
              preload="auto"
              muted
              playsInline
              onSeeked={() => markReady(artifact.path)}
              onLoadedData={() => {
                // seek 不稳（大文件/慢盘）时别留一个空格子：等不到 seeked 就认当前帧。
                window.setTimeout(() => markReady(artifact.path), 1200);
              }}
              onLoadedMetadata={(e) => {
                const video = e.currentTarget;
                const d = video.duration;
                const path = artifact.path;
                if (!path || !Number.isFinite(d) || d <= 0) {
                  markReady(path);
                  return;
                }
                setDurations((prev) => (prev[path] === d ? prev : { ...prev, [path]: d }));
                // 片头常是黑场：跳到 1/4 处再取帧，别拿第 0 帧当封面（截出来就是一块黑）。
                try {
                  video.currentTime = Math.min(Math.max(d * 0.25, 0.3), Math.max(d - 0.2, 0.3));
                } catch {
                  /* seek 不了（个别容器）就直接认当前帧，总比格子一直空着强 */
                  markReady(path);
                }
              }}
              onError={() => artifact.path && markBroken(artifact.path)}
            />
          ) : null}
          {artifact.media === "video" && !isBroken ? (
            <span className="nd-nc-tile-play" aria-hidden>
              ▶
            </span>
          ) : null}
          {dur && !isBroken ? <span className="nd-nc-tile-dur">{dur}</span> : null}
        </span>
        <span className="nd-nc-tile-name">{artifact.name}</span>
      </button>
    );
  };

  /** 右键菜单：简介谁都有；打开/定位/浏览器看按能力出现，已不在的文件不摆会失败的动作。 */
  /** 复制一律给绝对路径：相对路径只在工作区里成立，粘到终端/访达里用不了。
   *  解析失败（工作区外的老记录、宿主没挂这个通道）就退回原值，不报错也不给空。 */
  const copyPath = (rel: string) => {
    if (!onResolvePath) {
      copyToClipboard(rel);
      return;
    }
    void onResolvePath(rel)
      .then((abs) => copyToClipboard(abs ?? rel))
      .catch(() => copyToClipboard(rel));
  };

  const renderMenu = () => {
    if (!menu) return null;
    const { artifact } = menu;
    const path = artifact.path;
    const isGone = Boolean(menu.gone || (path && broken[path]));
    const entries: Array<{ id: string; label: string; run: () => void }> = [];
    if (menu.text !== undefined) {
      // 简介里的路径行：这里只有一件事可做，不把文件菜单那一套搬过来。
      const text = menu.text;
      entries.push({ id: "copy", label: t("artifacts.copyPath"), run: () => copyPath(text) });
    } else {
      entries.push({ id: "info", label: t("artifacts.info"), run: () => openInfo(artifact) });
      if (!isGone && path && onOpenFile) {
        entries.push({ id: "open", label: t("artifacts.open"), run: () => open(artifact) });
      }
      // 图片只多这两项：图是拿来用的，用户要的就是贴到别处（剪贴板）或存到本地（另存）。
      if (!isGone && path && artifact.media === "image") {
        entries.push({
          id: "copyImage",
          label: t("artifacts.copyImage"),
          // 在渲染层写剪贴板（主进程 clipboard 没有 writeImage；截图面板也是这条路径）。
          run: () => {
            const src = artifact.path ? mediaSrc?.(artifact.path) : undefined;
            if (!src) {
              onNotify?.(t("artifacts.copyImageFailed"));
              return;
            }
            void copyImageFromUrl(src).catch((e: unknown) =>
              onNotify?.(`${t("artifacts.copyImage")}：${e instanceof Error ? e.message : String(e)}`),
            );
          },
        });
        if (onSaveImage) {
          entries.push({ id: "saveImage", label: t("artifacts.saveImage"), run: () => onSaveImage(path) });
        }
      }
      // 位图不给「查看差异」：我们只有文本 diff，图片点进去只会看到二进制。
      if (!isGone && path && onOpenDiffFile && artifact.media !== "image") {
        entries.push({ id: "diff", label: t("artifacts.showDiff"), run: () => onOpenDiffFile(path) });
      }
      if (!isGone && path && onRevealPath) {
        entries.push({ id: "reveal", label: t("artifacts.reveal"), run: () => onRevealPath(path) });
      }
      if (!isGone && path && onOpenInBrowser && browserOpenable(path)) {
        entries.push({ id: "browser", label: t("artifacts.openInBrowser"), run: () => onOpenInBrowser(path) });
      }
      if (path) {
        entries.push({ id: "copy", label: t("artifacts.copyPath"), run: () => copyPath(path) });
      }
    }
    /* 贴边时要翻到鼠标左侧/上方，否则菜单会挂在窗口外面。 */
    const width = 196;
    const height = entries.length * 30 + 10;
    const left = Math.max(8, Math.min(menu.x, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(menu.y, window.innerHeight - height - 8));
    return createPortal(
      <div className="nd-nc-menu" role="menu" style={{ left, top, width }}>
        {entries.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="menuitem"
            className="nd-nc-menu-item"
            onClick={() => {
              setMenu(null);
              entry.run();
            }}
          >
            {entry.label}
          </button>
        ))}
      </div>,
      document.body,
    );
  };

  /** 简介浮层：知道多少写多少，不知道的就不开那一行——不拿占位符充数。 */
  const renderInfo = () => {
    if (!info) return null;
    const { artifact } = info;
    const seconds = artifact.path ? durations[artifact.path] : undefined;
    const shownPath = info.absPath ?? artifact.path;
    const rows: Array<[string, string]> = [];
    if (shownPath) rows.push([t("artifacts.info.path"), shownPath]);
    rows.push([t("artifacts.info.type"), artifact.badge]);
    if (info.sizeBytes !== undefined) rows.push([t("artifacts.info.size"), fmtBytes(info.sizeBytes)]);
    if (info.dims) rows.push([t("artifacts.info.dims"), info.dims]);
    const dur = fmtDuration(seconds);
    if (dur) rows.push([t("artifacts.info.duration"), dur]);
    return createPortal(
      <div
        className="nd-nc-stage"
        role="dialog"
        aria-modal="true"
        aria-label={artifact.name}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) setInfo(null);
        }}
      >
        <div className="nd-nc-info-card">
          <div className="nd-nc-info-head">
            <span className="nd-nc-info-name">{artifact.name}</span>
            {iconBtn("x", t("artifacts.collapse"), ICON.close, () => setInfo(null))}
          </div>
          <dl className="nd-nc-info-rows">
            {rows.map(([label, value]) => {
              // 路径行：显示绝对路径，要拿走就右键——点一下就能复制看着方便，
              // 但它和“点行看详情”撞在一起，且只能靠一个浮层文案告诉用户，所以改回菜单。
              const isPath = value === shownPath;
              return (
                <div className="nd-nc-info-row" key={label}>
                  <dt>{label}</dt>
                  <dd
                    className={isPath ? "is-path" : undefined}
                    onContextMenu={
                      isPath
                        ? (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setMenu({ x: e.clientX, y: e.clientY, artifact, text: value });
                          }
                        : undefined
                    }
                  >
                    {value}
                  </dd>
                </div>
              );
            })}
            {info.settled ? null : (
              <div className="nd-nc-info-row">
                <dt>{t("artifacts.info.reading")}</dt>
                <dd>…</dd>
              </div>
            )}
          </dl>
        </div>
      </div>,
      document.body,
    );
  };

  /** 一组媒体：一律两列——单条也占一格（通栏一张图就 220px，滚动成本比右边那点留白贵得多）。
   *  要看清就点开，弹一层出来播，不在列表里就地长高。
   *  音频没有画面，塞进 16:9 只会得到一块灰板：退回行卡，名字和目录才是它的信息。 */
  const renderMedia = (items: RunArtifact[]) => {
    // 音频没有画面、文件又读不到的，塞进 16:9 格子只会得到一块灰板：一起退回行卡。
    const asRow = (a: RunArtifact) => a.media === "audio" || Boolean(a.path && broken[a.path]);
    const shots = items.filter((a) => !asRow(a));
    const tracks = items.filter(asRow);
    return (
      <>
        {shots.length > 0 ? <div className="nd-nc-gallery">{shots.map(renderTile)}</div> : null}
        {tracks.map(renderArtifact)}
      </>
    );
  };

  /** 分类行：空分类直接不出现（点进去看空比没有入口更糟）；选中靠字重 + 淡底色，
   *  不做分段控件那种整块高亮——它和上面那个范围下拉是两个维度，不能看着像同一个开关。 */
  const renderFilters = () => (
    <div className="nd-nc-filters">
      {FILTERS.map(({ id, label }) => {
        const n = filterCounts[id];
        if (id !== "all" && n === 0) return null;
        return (
          <button
            key={id}
            type="button"
            className={`nd-nc-filter${filter === id ? " on" : ""}`}
            aria-pressed={filter === id}
            onClick={() => setFilter(id)}
          >
            {t(label)}
            <span>{n}</span>
          </button>
        );
      })}
    </div>
  );

  /** 变更状态：新增 / 更新 / 已删除 / 重命名。只作 title 与无障碍标签，不再占一行。 */
  const changeLabel = (kind: RunFile["kind"]) =>
    kind === "created"
      ? t("artifacts.change.created")
      : kind === "deleted"
        ? t("artifacts.change.deleted")
        : kind === "renamed"
          ? t("artifacts.change.renamed")
          : t("artifacts.change.modified");

  /** 状态字母：与 VS Code SCM / GitHub Desktop 同一套，右端对齐成一列。 */
  const changeMark = (kind: RunFile["kind"]) =>
    kind === "created" ? "A" : kind === "deleted" ? "D" : kind === "renamed" ? "R" : "M";

  /** 「变更的文件」：不进画廊（代码/配置看一眼文件名就够），按顶层目录分组。
   *  一次会话的产物往往只落在几个目录里，平铺成一列看不出结构，也抢救不回屏幕。 */
  const renderFiles = () => {
    if (files.length === 0) return null;
    const buckets: { key: string; items: RunFile[] }[] = [];
    const byKey = new Map<string, (typeof buckets)[number]>();
    for (const file of files) {
      const key = topBucketOfPath(file.path);
      let bucket = byKey.get(key);
      if (!bucket) {
        bucket = { key, items: [] };
        byKey.set(key, bucket);
        buckets.push(bucket);
      }
      bucket.items.push(file);
    }
    const grouped = buckets.length > 1;
    const row = (file: RunFile) => {
        // 删除行只是记录：那一轮确实把它删了。点开只会失败，所以不给入口。
        const gone = file.kind === "deleted";
        const dir = shortDirOfPath(file.path);
        const label = changeLabel(file.kind);
        return (
            <div
              key={`f:${file.path}`}
              className={`nd-nc-card nd-nc-card--artifact nd-nc-change is-${file.kind}${gone ? " is-deleted" : ""}`}
              role={gone ? undefined : "button"}
              tabIndex={gone ? undefined : 0}
              title={`${label} · ${file.path}`}
              onClick={gone ? undefined : () => onOpenFile?.(file.path)}
              onKeyDown={
                gone
                  ? undefined
                  : (e) => {
                      if (e.key !== "Enter" && e.key !== " ") return;
                      e.preventDefault();
                      onOpenFile?.(file.path);
                    }
              }
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setMenu({ x: e.clientX, y: e.clientY, artifact: fileArtifact(file), gone });
              }}
            >
              <span className="nd-nc-art-thumb">
                <span className={`nd-nc-art-badge nd-nc-art-badge--${docTone(file.badge).id}`}>
                  {docTone(file.badge).label}
                </span>
              </span>
              <div className="nd-nc-main">
                <span className="nd-nc-title">{file.name}</span>
                {dir ? <span className="nd-nc-meta">{dir}</span> : null}
              </div>
          <span className={`nd-nc-change-mark is-${file.kind}`} aria-label={label}>
            {changeMark(file.kind)}
          </span>
          {!gone && (onOpenFile || onRevealPath) ? (
            <div className="nd-nc-art-acts">
              {onOpenFile ? iconBtn("o", t("artifacts.open"), ICON.open, () => onOpenFile(file.path), true) : null}
              {onRevealPath ? iconBtn("r", t("artifacts.reveal"), ICON.reveal, () => onRevealPath(file.path)) : null}
            </div>
          ) : null}
        </div>
      );
    };
    return (
      <section className="nd-nc-group">
        <h4 className="nd-nc-group-label">
          {t("artifacts.group.files")}
          <span>{files.length}</span>
        </h4>
        {(grouped ? buckets : [{ key: "", items: files }]).map((bucket) => (
          <div className="nd-nc-subgroup" key={`g:${bucket.key}`}>
            {grouped ? (
              <h5 className="nd-nc-subgroup-label">
                {bucket.key === "" ? t("artifacts.group.root") : bucket.key}
                <span>{bucket.items.length}</span>
              </h5>
            ) : null}
            {bucket.items.map(row)}
          </div>
        ))}
      </section>
    );
  };

  return (
    <>
    <div className="nd-nc" data-channel="artifacts">
      <div className="nd-nc-head">
        <span className="nd-nc-heading">{t("artifacts.title")}</span>
        <div className="nd-nc-head-actions">
          <div className="nd-nc-scope">
            <button
              type="button"
              className="nd-nc-scope-btn"
              aria-expanded={rangeOpen}
              aria-haspopup="menu"
              onClick={() => setRangeOpen((v) => !v)}
            >
              {t(scope === "session" ? "artifacts.scope.session" : "artifacts.scope.turn")}
              <svg className="nd-nc-scope-caret" viewBox="0 0 10 6" aria-hidden>
                <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            </button>
            {rangeOpen ? (
              <ul className="nd-nc-scope-menu" role="menu">
                {(["session", "turn"] as const).map((key) => (
                  <li key={key}>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={scope === key}
                      className={scope === key ? "on" : undefined}
                      onClick={() => {
                        setScope(key);
                        setRangeOpen(false);
                      }}
                    >
                      <svg className="nd-nc-scope-check" viewBox="0 0 12 12" aria-hidden>
                        <path
                          d="M2.5 6.5l2.5 2.5 4.5-5"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                      {t(key === "session" ? "artifacts.scope.session" : "artifacts.scope.turn")}
                      <span>{counts[key]}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
          <button type="button" className="nd-nc-more" aria-label={t("context.debug.close")} onClick={onClose}>
            ×
          </button>
        </div>
      </div>

      <div className="nd-nc-body">
        {total === 0 ? (
          <p className="nd-nc-empty">
            {t(scope === "turn" ? "artifacts.empty.turn" : "artifacts.empty.session")}
          </p>
        ) : (
          <>
            {renderFilters()}
            {shownCount === 0 ? <p className="nd-nc-empty">{t("artifacts.empty.filter")}</p> : null}
            {scope === "session" ? (
              visibleGroups.map((group, gi) => {
                const groupMedia = group.artifacts.filter((a) => artifactSectionOf(a) === "media");
                const groupPlans = group.artifacts.filter((a) => artifactSectionOf(a) === "plan");
                const groupDocs = group.artifacts.filter((a) => artifactSectionOf(a) === "doc");
                const groupOthers = group.artifacts.filter((a) => artifactSectionOf(a) === "other");
                const justNow = gi === 0 && group.createdAtMs > 0 && Date.now() - group.createdAtMs < JUST_NOW_MS;
                return (
                  <section className="nd-nc-turn" key={group.runId}>
                    <h4 className="nd-nc-turn-head">
                      {/* 整行就是「回会话里看这一轮」的入口：光有标题的话，这一行读完就没了用处。 */}
                      <button
                        type="button"
                        className="nd-nc-turn-jump"
                        disabled={!onLocateRun}
                        title={onLocateRun ? t("artifacts.locateRun") : undefined}
                        onClick={onLocateRun ? () => onLocateRun(group.runId) : undefined}
                      >
                        <span className="nd-nc-turn-time">
                          {justNow ? t("artifacts.justNow") : fmtWhen(group.createdAtMs, t("artifacts.yesterday"))}
                        </span>
                        <span className="nd-nc-turn-title" title={group.title}>
                          {group.title}
                        </span>
                        {onLocateRun ? (
                          <svg className="nd-nc-turn-jump-arrow" viewBox="0 0 12 12" aria-hidden>
                            <path d="M3.4 8.6 8.6 3.4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                            <path d="M4.7 3.4h3.9v3.9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        ) : null}
                      </button>
                    </h4>
                    {groupMedia.length > 0 ? renderMedia(groupMedia) : null}
                    {groupPlans.map(renderArtifact)}
                    {groupDocs.map(renderArtifact)}
                    {groupOthers.map(renderArtifact)}
                  </section>
                );
              })
            ) : (
              <>
                {(filter === "all" || filter === "plan") && deliverables.length > 0 ? (
                  <section className="nd-nc-group">
                    <h4 className="nd-nc-group-label">
                      {t("artifacts.group.plans")}
                    </h4>
                    {deliverables.map(renderArtifact)}
                  </section>
                ) : null}

                {(filter === "all" || filter === "media") && media.length > 0 ? (
                  <section className="nd-nc-group">
                    <h4 className="nd-nc-group-label">
                      {t("artifacts.group.media")}
                    </h4>
                    {renderMedia(media)}
                  </section>
                ) : null}

                {(filter === "all" || filter === "doc") && docs.length > 0 ? (
                  <section className="nd-nc-group">
                    <h4 className="nd-nc-group-label">
                      {t("artifacts.group.docs")}
                    </h4>
                    {docs.map(renderArtifact)}
                  </section>
                ) : null}

                {(filter === "all" || filter === "other") && others.length > 0 ? (
                  <section className="nd-nc-group">
                    <h4 className="nd-nc-group-label">
                      {t("artifacts.group.others")}
                    </h4>
                    {others.map(renderArtifact)}
                  </section>
                ) : null}
              </>
            )}
            {showFiles ? renderFiles() : null}
          </>
        )}
        {scope === "session" ? (
          <SessionContextSections
            resources={resources}
            subagents={subagents}
            background={backgroundTasks}
            mediaSrc={mediaSrc}
            onOpenFile={onOpenFile}
            onPreviewResource={(resource) =>
              onPreviewArtifact?.({
                id: `res:${resource.path}`,
                badge: artifactBadge(resource.path),
                name: resource.name,
                path: resource.path,
                media: artifactMediaOf(resource.path),
              })
            }
            onOpenSubagent={onOpenSubagent}
            onLocateRun={onLocateRun}
          />
        ) : null}
      </div>
    </div>
      {renderMenu()}
      {renderInfo()}
    </>
  );
}
