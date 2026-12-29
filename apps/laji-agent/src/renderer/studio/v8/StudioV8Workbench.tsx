/**
 * 短剧工作台 v8（原型 01-原型源码/index.html 的 React 落地）。
 *
 * 和上一代的区别：六步流程（设定 / 资产 / 剧本 / 分镜 / 生成 / 后期）是**同一页**，
 * 顶部 spec-chip 常驻、每一步在同一页里切，不再每步换一套三栏。
 *
 * DOM 与 class 严格照原型：类名统一带 v8- 前缀（见 studio-v8.css），
 * 两代实现可以同页共存，逐屏截图比对时不会互踩。
 */

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import type { DramaShot, DramaShotState } from "../StudioSubViews";
import { shotRunPct } from "../StudioSubViews";
import { V8CanvasModal, V8CastModal, V8GenreModal, V8StyleModal } from "./StudioV8Modals";
import type { V8SpecModalKey } from "./StudioV8Modals";
import { V8ReframeModal } from "./StudioV8Reframe";
import { StudioV8AiPanel } from "./StudioV8AiPanel";
import { AssetsPane, GenPane, PostPane, ScriptPane, SetupPane, EMPTY_ASSET_BOARD, type AssetBoard, type AssetCard, type AssetLook } from "./StudioV8Panes";
import { plainDesc } from "./plainText";
import { castInEpisode } from "./scriptOps";
import type { ShotSeed } from "./scriptOps";
import { castDescOf } from "./castSheetStore";
import { briefTail, shotSec } from "../format";
import { studioMediaUrl, mediaKindOfRel } from "../../../shared/studio-media-path";
import { MediaLightbox, VideoThumb } from "../StudioMedia";
import { episodeTag, useShotDubs } from "./shot-dub";
import { jobsOf } from "../store";
import { pickStudioUpload } from "../../studio-bridge";

export type V8Step = "setup" | "script" | "assets" | "shots" | "gen" | "post";

const V8_STEPS: readonly { key: V8Step; label: string; desc: string }[] = [
  { key: "setup", label: "设定", desc: "题材 · 风格 · 画布" },
  { key: "assets", label: "资产", desc: "角色 · 场景 · 道具" },
  { key: "script", label: "剧本", desc: "分场 · 台词 · 节奏" },
  { key: "shots", label: "分镜", desc: "机位 · 时长 · 提示" },
  { key: "gen", label: "生成", desc: "批量 · 队列 · 进度" },
  { key: "post", label: "后期", desc: "剪辑 · 字幕 · 配乐" },
];

const STATE_TEXT: Record<DramaShotState, string> = {
  done: "已完成",
  /* 「待选」没人看得懂：它的意思是「片子已经有了，但还没点哪一版定稿」 */
  ready: "待定版",
  run: "生成中",
  wait: "待生成",
  fail: "失败",
};

const STATE_CLS: Record<DramaShotState, string> = {
  done: "v8-st-done",
  ready: "v8-st-wait",
  run: "v8-st-run",
  wait: "v8-st-wait",
  fail: "v8-st-fail",
};

/**
 * 主区一格只有一百多像素寛，而引擎那句拒绝有两百多字（「... needs ~35.8 GB (17.4 GB DiT +
 * 18.4 GB for 47610 sequence rows) but 25.5 GB is available」）。不压缩就会把整张卡撑满，
 * 压得太狠又回到「只有失败两个字」。所以按最常见的两种原因给一句说得完的话。
 */
function shortFailure(error: string | undefined): string {
  if (!error) return "没出片 · 无错误信息";
  if (/api[_ ]?key|unauthorized|401|invalid token|quota|insufficient/i.test(error))
    return "模型还没接通 · 去设置里填一次密钥";
  if (/GB is available|free GPU memory|显存/i.test(error)) return "渲染资源不足 · 降分辨率或帧数重试";
  if (/timed?\s?out|timeout/i.test(error)) return "超时 · 这一镜太长了";
  return error.length > 28 ? `${error.slice(0, 28)}…` : error;
}

/** 已等多久：绿幕上只给一眼能读的长度，超过一分钟就转成 mm:ss */
function formatWait(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

/** 景别/机位/运镜/时长的可选值：每条带一句人话，选的时候不用猜。 */
const V8_SIZE_OPTS = [
  { v: "特写", tip: "脸与手，情绪压到最近" },
  { v: "近景", tip: "胸以上，说台词和反应" },
  { v: "中景", tip: "腰以上，人和动作一起" },
  { v: "全景", tip: "整个人，看得出处境" },
  { v: "远景", tip: "人和景一起交代" },
] as const;
const V8_ANGLE_OPTS = [
  { v: "平视", tip: "正常视角，最不抢戏" },
  { v: "俯拍", tip: "往下压，显弱显小" },
  { v: "仰拍", tip: "往上抬，压人一头" },
  { v: "过肩", tip: "从对方肩后看，对话对峙" },
  { v: "侧背", tip: "背对镜头，藏表情" },
] as const;
const V8_MOVE_OPTS = [
  { v: "固定", tip: "不动，稳" },
  { v: "推", tip: "逼近，加压" },
  { v: "拉", tip: "退开，抽离" },
  { v: "横移", tip: "平行跟着走" },
  { v: "摇", tip: "原地转头看出去" },
  { v: "跟", tip: "贴着人一起动" },
] as const;
const V8_INS_DUR_OPTS = [3, 5, 8, 10] as const;
function durTip(d: number): string {
  if (d <= 3) return "卡节奏，一句短话";
  if (d <= 5) return "一句话说完";
  if (d <= 8) return "一段动作";
  return "空镜与调度";
}

/** 这一镜已经有片又开跑：是重跑，不是第一次生成。 */
function shotRerun(s: DramaShot): boolean {
  return s.state === "run" && s.relPath !== undefined;
}

/** 状态徽标文案：重跑的镜不说「生成中」，不然看着像之前那版丢了。 */
function shotStateText(s: DramaShot, pct: number | null): string {
  /* 排在别的单后面还没开跑：写「生成中 96%」是假的，看不出它在等谁。 */
  if (s.state === "run" && s.runQueued === true) return "排队中";
  const pctText = pct === null ? "" : ` ${pct}%`;
  return `${shotRerun(s) ? "重跑中" : STATE_TEXT[s.state]}${pctText}`;
}
/** 这一镜的产物是视频还是图：决定缩略位用 <video> 还是背景图。 */
function shotIsVideo(rel: string | undefined): boolean {
  return rel !== undefined && mediaKindOfRel(rel) === "video";
}

/**
 * 检查器里那几格的取值弹框：点开是一层玻璃，选完就关。
 * 用 portal 浮在窗口上——检查器自己是 overflow:auto，在里面展开会被裁掉。
 */
function V8InsCell(props: {
  label: string;
  /** 当前值，用来标记选中的那条 */
  value: string;
  /** 脸上显示的字，空值时给默认档 */
  text: string;
  options: readonly { v: string; tip: string }[];
  onPick: (v: string) => void;
}) {
  const btn = useRef<HTMLButtonElement | null>(null);
  const [at, setAt] = useState<{ left: number; top: number; width: number } | null>(null);
  const open = at !== null;
  const place = () => {
    const el = btn.current;
    if (el === null) return;
    const r = el.getBoundingClientRect();
    const width = Math.max(236, r.width);
    setAt({
      left: Math.min(r.left, Math.max(8, window.innerWidth - width - 12)),
      top: r.bottom + 6,
      width,
    });
  };
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => {
      const t = e.target as Node | null;
      if (t === null) return;
      if (btn.current?.contains(t) === true) return;
      if (t instanceof Element && t.closest(".v8-ins-pop") !== null) return;
      setAt(null);
    };
    /* 一滚就收：浮层是 fixed 的，跟着检查器滚会飘到错的地方 */
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("scroll", away, true);
    window.addEventListener("resize", away);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("scroll", away, true);
      window.removeEventListener("resize", away);
    };
  }, [open]);
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`v8-ins-cell${open ? " is-open" : ""}`}
        title={`点一下选${props.label}`}
        onClick={() => (open ? setAt(null) : place())}
      >
        {props.label}
        <b>{props.text}</b>
        <i className="v8-ins-caret">▾</i>
      </button>
      {at === null
        ? null
        : createPortal(
            <div className="v8-ins-pop" style={{ left: at.left, top: at.top, width: at.width }}>
              <div className="v8-ins-pop-head">选{props.label}</div>
              {props.options.map((o) => (
                <button
                  key={o.v}
                  type="button"
                  className={`v8-ins-opt${o.v === props.value ? " is-on" : ""}`}
                  onClick={() => {
                    props.onPick(o.v);
                    setAt(null);
                  }}
                >
                  <b>{o.v}</b>
                  <i>{o.tip}</i>
                  {o.v === props.value ? <em>✓</em> : null}
                </button>
              ))}
            </div>,
            document.body,
          )}
    </>
  );
}

export type V8ShotPatch = {
  brief?: string;
  line?: string;
  size?: string;
  angle?: string;
  move?: string;
  dur?: number;
  /** 首/尾帧（工作区相对路径）：出片时当参考，界面上当缩略图 */
  firstRel?: string;
  lastRel?: string;
};

export type V8WorkbenchProps = {
  projectName: string;
  /** 这一部的封面（工作区相对路径）。以前这里是块空 span，有封面也一直黑着。 */
  cover?: string | null;
  /**
   * 这部剧自己的 id。资产板、选角、拆分标记都按它存，不按剧名——
   * 同名新建一部剧时，会冒出上一部剧的角色卡和分镜。
   */
  projectId: string;
  episodeTitle: string;
  /** 这一部下面有哪几集：点顶栏中间那块切集，切过去看到的都是那一集自己的正文/分镜/成片。 */
  episodes: readonly { id: string; name: string; shots: number; done: number }[];
  episodePageId: string;
  canRemoveEpisode: boolean;
  onPickEpisode: (pageId: string) => void;
  onAddEpisode: () => void;
  onRemoveEpisode: (pageId: string) => void;
  /** 导入剧本：文件里切出几集就落几集，一集一条正文 */
  onImportEpisodes?: (bodies: readonly string[]) => void;
  ratio: string;
  resolution: string;
  fps: number;
  durationSec: number;
  model: string;
  genre: string;
  styleName: string;
  /** 题材/风格的更改落库：只改这里的 state，切集、重开就丢了 */
  onSpecChange?: (patch: { genre?: string; style?: string }) => void;
  shots: readonly DramaShot[];
  /** 每集一份镜头表：生成屏的手风琴用它一次铺开全剧，勾选可跨集 */
  episodeShots: readonly { pageId: string; name: string; shots: readonly DramaShot[] }[];
  scriptText: string;
  onScriptChange: (text: string) => void;
  onShotUpdate: (id: string, patch: V8ShotPatch) => void;
  onShotAdd: (seed?: V8ShotPatch) => void;
  /** 定这一镜用哪一版 take：不接这个，出片的镜永远停在「待定版」 */
  onShotPick: (shotId: string, jobId: string) => void;
  /** 这一镜还在跑（或还在排队）：停掉它，已落盘的产物不动。 */
  onStopShot: (shotId: string) => void;
  /** 在某镜左侧或右侧插一镜：右键菜单用，不传就退回末尾追加 */
  onShotInsert?: (id: string, side: "before" | "after") => void;
  /** 局部重拍改好首帧后重跑本镜：不接这个就只能退化成原样重生成 */
  onReframeRerun?: (shotId: string, frameRel: string) => void;
  onShotRemove: (id: string) => void;
  onShotMove: (id: string, delta: number) => void;
  /** 把剧本拆成镜头，返回拆出几镜（0 = 正文里没什么可拆的） */
  onSplitShots: (text: string, picked?: readonly ShotSeed[]) => number;
  onBatchGenerate: (
    items: readonly { id: string; prompt: string; refs?: readonly string[]; pageId?: string }[],
    opts?: { keyframes?: boolean; relay?: boolean },
  ) => void;
  onBatchStop: () => void;
  onExportScript: (text: string) => void;
  /** 切生成模型：空着就只提示，不改全局设置 */
  onModelChange?: (model: string) => void;
  /** 改画布分辨率（480p / 720p / 1080p）：显存不够时这是最有效的一档 */
  onResolutionChange?: (resolution: string) => void;
  /**
   * `refs` 是这一镜出场人物的定妆图（工作区相对路径），顺序与提示词里的编号一致。
   * 不给就是老行为：只用画面上挂的参考。
   */
  onGenerate: (prompt: string, shotId?: string, refs?: readonly string[]) => void | string | undefined | Promise<string | undefined>;
  onCanvasChange?: (patch: { ratio?: string; resolution?: string; fps?: number }) => void;
  onBack: () => void;
};

/**
 * 造型的 `eps` 是人写的集区间：「1–4」「1,3」「5」。空串表示整部通用。
 * 只在生成时用来挑图，不改用户填的东西。
 */
function lookCoversEps(eps: string, epNo: number): boolean {
  const s = eps.trim();
  if (s === "") return true;
  for (const part of s.split(/[,\s、，]+/).filter((x) => x !== "")) {
    const seg = part.replace(/[–—~～至到]/g, "-").split("-");
    const lo = Number(seg[0]);
    if (!Number.isFinite(lo)) continue;
    const rawHi = seg[1] ?? "";
    const hi = rawHi.trim() === "" ? lo : Number(rawHi);
    if (!Number.isFinite(hi)) continue;
    if (epNo >= lo && epNo <= hi) return true;
  }
  return false;
}

/**
 * 本集这个人长什么样：指定了这一集的造型优先，其次通用造型，最后退回角色卡主图。
 * 空串 = 这人还没放过图，出片时不能拿来当参考。
 */
function faceRelOf(
  card: { rel: string; looks?: readonly { rel: string; eps: string }[] },
  epNo: number,
): string {
  const looks = (card.looks ?? []).filter((l) => l.rel !== "");
  const scoped = looks.find((l) => l.eps.trim() !== "" && lookCoversEps(l.eps, epNo));
  const anyLook = looks.find((l) => l.eps.trim() === "");
  return scoped?.rel ?? anyLook?.rel ?? card.rel;
}

/**
 * 读回资产板。
 *
 * 老的「服装 · 音色」页已经并进角色卡了：名字能对上某个角色，就把那张图挂成那人的
 * 造型；对不上的单列成一张角色卡（人设里写明来历），不把用户做过的图弄丢。
 */
function readAssetBoard(raw: string): AssetBoard {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const card = (c: Partial<AssetCard>): AssetCard => ({
    id: String(c.id ?? ""),
    name: String(c.name ?? ""),
    rel: String(c.rel ?? ""),
    desc: String(c.desc ?? ""),
    looks: Array.isArray(c.looks)
      ? c.looks.map((l) => ({
          id: String(l.id ?? ""),
          rel: String(l.rel ?? ""),
          name: String(l.name ?? ""),
          eps: String(l.eps ?? ""),
        }))
      : [],
    voice:
      c.voice !== undefined && c.voice !== null && typeof c.voice === "object"
        ? { rel: String(c.voice.rel ?? ""), name: String(c.voice.name ?? ""), secs: Number(c.voice.secs ?? 0) || 0 }
        : undefined,
    /* 场景卡才有：写空就不落键，老包读进来不会无中生有一堆空串。 */
    ...(typeof c.light === "string" && c.light !== "" ? { light: c.light } : {}),
    ...(typeof c.ambience === "string" && c.ambience !== "" ? { ambience: c.ambience } : {}),
  });
  const pick = (v: unknown) => (Array.isArray(v) ? (v as Partial<AssetCard>[]).map(card) : []);
  const roles = pick(parsed.role);
  for (const old of pick(parsed.look)) {
    if (old.rel === "" && old.name.trim() === "") continue;
    const owner = roles.find((r) => r.name.trim() !== "" && r.name.trim() === old.name.trim());
    const look: AssetLook = { id: `ml${old.id}`, rel: old.rel, name: old.name, eps: "" };
    if (owner === undefined) {
      roles.push({
        id: `ma${old.id}`,
        name: old.name,
        rel: old.rel,
        desc: "（原来的「服装 · 音色」卡，还没挂到哪个角色上）",
        looks: [],
      });
    } else {
      owner.looks = [...(owner.looks ?? []), look];
    }
  }
  return { role: roles, scene: pick(parsed.scene), prop: pick(parsed.prop) };
}

export function StudioV8Workbench(props: V8WorkbenchProps) {
  const [step, setStep] = useState<V8Step>("setup");
  const [activeShotId, setActiveShotId] = useState<string | null>(null);
  const boardRef = useRef<HTMLElement | null>(null);
  const [draftShotLine, setDraftShotLine] = useState("");
  const [modal, setModal] = useState<V8SpecModalKey | null>(null);
  /** 检查器里点缩略图就开这一层。 */
  const [genre, setGenre] = useState<string>(props.genre);
  const [styleName, setStyleName] = useState<string>(props.styleName);
  // 题材/风格存在剧上：外面（切集、重开、别处改）变了就跟上。
  useEffect(() => {
    setGenre(props.genre);
    setStyleName(props.styleName);
  }, [props.genre, props.styleName]);
  const [ratio, setRatio] = useState<string>(props.ratio);
  const [resolution, setResolution] = useState<string>(props.resolution);
  const [fps, setFps] = useState<number>(props.fps);
  const [boardView, setBoardView] = useState<"board" | "list">("board");
  const [toast, setToast] = useState<string | null>(null);
  /** 镜头右键菜单：存屏幕坐标，菜单 fixed 定位贴鼠标，点空白处关。 */
  const [shotMenu, setShotMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  /** 局部重拍弹层：只在已有成片的镜上开，没成片就没帧可改。 */
  const [reframe, setReframe] = useState<{ shotId: string; shotNo: number; videoRel: string } | null>(null);
  const openShotMenu = (e: ReactMouseEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();
    setShotMenu({ id, x: e.clientX, y: e.clientY });
  };

  /**
   * 资产卡（角色 / 场景 / 道具）。
   *
   * 放在这一层而不是面板里：步骤切来切去、镜头点上点下，面板都会重新挂载，
   * 卡片只要留在面板 state 就会“加完就没了”。存本地是为了重开应用还记得。
   */
  const assetKey = `laji:v8:assets:${props.projectId}`;
  const [assets, setAssets] = useState<AssetBoard>(() => {
    try {
      const raw = localStorage.getItem(assetKey);
      if (raw === null) return EMPTY_ASSET_BOARD;
      return readAssetBoard(raw);
    } catch {
      return EMPTY_ASSET_BOARD;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(assetKey, JSON.stringify(assets));
    } catch {
      // 存不下就只留内存，不因此把界面搞挂。
    }
  }, [assetKey, assets]);

  /**
   * 剧本里认出来的人：第一次进工作台就把角色卡建好，不用一条条手加。
   *
   * 只在「一张角色卡都没有」且没做过时跑一次：删卡是明确意图，重进时不该又冒出来。
   */
  const seedKey = `laji:v8:roles-seeded:${props.projectId}`;
  useEffect(() => {
    if (props.scriptText.trim() === "" || assets.role.length > 0) return;
    try {
      if (localStorage.getItem(seedKey) === "1") return;
    } catch {
      return;
    }
    const names = castInEpisode(props.scriptText)
      .filter((n) => !NOT_CAST.has(n))
      .slice(0, 12);
    if (names.length === 0) return;
    /* 剧本自带的「## 人物」里写着每个人是什么样：建卡的同时把人设一并填上，
       不让人对着一张空卡从零想。 */
    const descOf = castDescOf(props.projectId);
    const stamp = Date.now();
    setAssets((prev) =>
      prev.role.length > 0
        ? prev
        : {
            ...prev,
            role: names.map((n, k) => ({ id: `a${stamp}${k}`, name: n, rel: "", desc: descOf.get(n) ?? "" })),
          },
    );
    try {
      localStorage.setItem(seedKey, "1");
    } catch {
      // 记不住就下次再认一遍，不会脏数据
    }
  }, [assets.role.length, props.scriptText, seedKey]);

  /**
   * 已经建好、人设还空着的角色卡：人物表里有人设就补上。
   *
   * 这张卡可能是导入前就建好的（那时还没有人物表）；只填空的人设，
   * 用户自己写过、改过的一律不动，也不能因为补了一次就不再补新的。
   */
  useEffect(() => {
    if (props.scriptText.trim() === "" || assets.role.length === 0) return;
    const descOf = castDescOf(props.projectId);
    if (descOf.size === 0) return;
    const fill = (c: AssetCard): string =>
      c.desc.trim() === "" ? (descOf.get(c.name) ?? "") : c.desc;
    if (!assets.role.some((c) => fill(c) !== c.desc)) return;
    setAssets((prev) => ({ ...prev, role: prev.role.map((c) => ({ ...c, desc: fill(c) })) }));
  }, [assets.role, props.projectId, props.scriptText]);

  /**
   * 导入的剧本没人拆过镜：第一次进来直接拆好，分镜屏一打开就有镜头和提示词。
   *
   * 只在分镜为空时跑一次——已经拆过、已经手改过的，一律不碰。
   */
  const splitKey = `laji:v8:split-seeded:${props.episodePageId}`;
  const splitTried = useRef<string | null>(null);
  useEffect(() => {
    if (props.shots.length > 0 || props.scriptText.trim() === "") return;
    if (splitTried.current === splitKey) return;
    splitTried.current = splitKey;
    try {
      if (localStorage.getItem(splitKey) === "1") return;
    } catch {
      return;
    }
    const n = props.onSplitShots(props.scriptText);
    if (n <= 0) return;
    try {
      localStorage.setItem(splitKey, "1");
    } catch {
      // 同上
    }
  }, [props.scriptText, props.shots.length, props.onSplitShots, splitKey]);

  /**
   * 本集角色：从角色卡里挑的人，按集存。
   *
   * 存成「集 → 角色卡 id」的一张表，而不是每集一个 key：切集时不会把上一集的
   * 名单写到新集头上。选的不是名字字符串，是卡本身——出片要的是定妆图和人设。
   */
  const castKey = `laji:v8:cast:${props.projectId}`;
  const [castByEp, setCastByEp] = useState<Record<string, string[]>>(() => {
    try {
      const raw = localStorage.getItem(castKey);
      if (raw === null) return {};
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const out: Record<string, string[]> = {};
      for (const [ep, ids] of Object.entries(parsed)) {
        if (Array.isArray(ids)) out[ep] = ids.map((x) => String(x));
      }
      return out;
    } catch {
      return {};
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(castKey, JSON.stringify(castByEp));
    } catch {
      // 存不下就只留内存
    }
  }, [castKey, castByEp]);
  const castIds = castByEp[props.episodePageId] ?? [];
  /** 本集真正用到的角色卡：没挑就空，左栏回落到剧本里认出来的名字。 */
  const castRoles = assets.role.filter((r) => castIds.includes(r.id));

  const epNo = Math.max(1, props.episodes.findIndex((e) => e.id === props.episodePageId) + 1);
  /**
   * 本集每个人长什么样：这是「同一个人」的唯一依据。
   * 名字进提示词、图按同一顺序进参考并编号，模型才分得清图里是谁。
   */
  const castFaces = (castRoles.length > 0 ? castRoles : assets.role)
    .map((c) => ({
      name: c.name.trim(),
      rel: faceRelOf(c, epNo),
      voiceRel: (c.voice?.rel ?? "").trim(),
    }))
    .filter((f) => f.name !== "" && f.rel !== "");
  /** 一镜里堆多了会互相抢主体：按各通道能吃的上限里最大的那个放，云端自己会截到 4。 */
  const MAX_FACES = 6;
  /** 声线槽（`ref_audios` 上限 3）跟配音一起搬走了，视频这边不再占位。 */
  /** 参考图潽总共 6 个（含首帧）：`strict_prompt_tags` 会校验提示词编号和实接槽数量一致，超一张就整片失败。 */
  const MAX_REFS = 6;
  /**
   * 这一镜真正出场的人：短文或台词里点了名的才算。
   * 一个名字都没点就是空镜／全景，不要把全片的人塞进来——每多一张脸，条件序列就长一截，
   * 六张脸能把十来张的镜拖到二十多分钟，还会让模型在几张脸之间抢主体。
   */
  const facesIn = (text: string): { name: string; rel: string; voiceRel: string }[] =>
    castFaces.filter((f) => f.name.trim() !== "" && text.includes(f.name)).slice(0, MAX_FACES);
  /**
   * 出片实际要发的参考素材：有首帧就它排第一，后面跟这几张脸。
   * 顺序必须和提示词里写的「参考图N 是谁」完全一致，否则模型对不上人。
   * 声线不进这个列表了——它只给配音用，见 `studio-tts-comfy`。
   */
  const refsFor = (
    shot: { brief: string; line?: string; who?: string; firstRel?: string } | undefined,
    brief?: string,
  ): string[] => {
    // 短文以现场输入为准：用户刚改完没保存的话，`shot.brief` 还是旧的，
    // 拿它算「这一镜出场谁」，人物就会和提示词里点名的那几个错开。
    // 台词也算：画面描述常写「他抬头」，谁在说话只在台词里点名。
    // `who` 也算：画面描述常写「她抹布停在窗上」，名字只在 who 字段里。
    const spoken = brief ?? shot?.brief ?? "";
    const text = `${spoken}\n${shot?.line ?? ""}\n${shot?.who ?? ""}`;
    if (text.trim() === "") return [];
    const firstRel = shot?.firstRel;
    const first = firstRel === undefined || firstRel === "" ? [] : [firstRel];
    const faces = facesIn(text).slice(0, Math.max(0, MAX_REFS - first.length));
    /* 声线不再递给视频模型：人声改由 IndexTTS2 单独合成（见 `studio-tts-comfy`），
       它一旦拿到声线参考就会照着念，和配音轨互相盖。这几个槽留给脸。 */
    return [...first, ...faces.map((f) => f.rel)];
  };
  /**
   * 首帧占掉参考位的第 1 位，提示词里人物编号从它后面数。
   * 必须和 `refsFor` 用同一套判断：空字符串也算「没首帧」，否则编号整体系一位、每张脸都对错人。
   */
  const firstOffset = (rel: string | undefined): number => (rel === undefined || rel === "" ? 0 : 1);

  /**
   * 全片共用的一句话降雨：风格/题材/角色已经拆成了结构化字段，
   * 这里灏给用户自己补「一句话基调」，例如「潮湿的南方小城，长镜头为主」。
   */
  const gKey = `laji:v8:global:${props.projectId}`;
  const [gPrompt, setGPrompt] = useState<string>(() => {
    try {
      const raw = localStorage.getItem(gKey);
      return raw === null ? "" : String((JSON.parse(raw) as { prompt?: unknown }).prompt ?? "");
    } catch {
      return "";
    }
  });
  const [gNegative, setGNegative] = useState<string>(() => {
    try {
      const raw = localStorage.getItem(gKey);
      return raw === null ? "" : String((JSON.parse(raw) as { negative?: unknown }).negative ?? "");
    } catch {
      return "";
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(gKey, JSON.stringify({ prompt: gPrompt, negative: gNegative }));
    } catch {
      // 存不下就只留内存
    }
  }, [gKey, gPrompt, gNegative]);

  /**
   * 输入卡那边导项目包时拿不到这里的 state，只能靠存储对齐：
   * 那边写完 `laji:v8:assets` 后广播一次，挂着的资产屏自己重读。
   */
  useEffect(() => {
    const onPack = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail !== undefined && detail !== props.projectId) return;
      try {
        const raw = localStorage.getItem(assetKey);
        if (raw !== null) setAssets(readAssetBoard(raw));
        const g = localStorage.getItem(gKey);
        if (g === null) return;
        const parsed = JSON.parse(g) as { prompt?: unknown; negative?: unknown };
        setGPrompt(String(parsed.prompt ?? ""));
        setGNegative(String(parsed.negative ?? ""));
      } catch {
        // 读不动就当没发生过，别把界面搞挂
      }
    };
    window.addEventListener("laji:v8:pack", onPack);
    return () => window.removeEventListener("laji:v8:pack", onPack);
  }, [assetKey, gKey, props.projectId]);

  /**
   * 出片前把全片设定拼在每条提示前面：风格、题材、角色定述、人物对应、全局提示词。
   * `refOffset` 是参考图里前几张被别人占了几位（带首帧时首帧占 1），人物编号从它往后数。
   */
  const withGlobal = (
    brief: string,
    refOffset = 0,
    line = "",
    cam?: {
      size?: string;
      angle?: string;
      move?: string;
      /** DramaShot 上存的是「5」这种字符串，StudioShot 是数字；两者都接。 */
      dur?: number | string;
      firstRel?: string;
      who?: string;
      action?: string;
      detail?: string;
      scene?: string;
      light?: string;
      sound?: string;
    },
  ) => {
    /* 名字可能只写在 `who` 字段里：画面描述常写「她抬头」「抹布停在窗上」，
       以前只拿 brief + 台词找名字，于是明明有人物戏的镜被当成空镜——
       既挂了「画面里不要出现任何人」，又不发定妆图，出片要么空气要么模型自己塞人。 */
    const spoken = `${brief}\n${line}\n${cam?.who ?? ""}`;
    /* 本集挑了角色卡就只带这几张的脸和定述；没挑就是全库角色（旧行为）。 */
    const source = castRoles.length > 0 ? castRoles : assets.role;
    /* 定述只写给这一镜真点名的人。以前是把整库角色铺在每条提示前面，
       于是空镜（大堂、走廊）也会被画成一个端菜的人。 */
    const named = source.filter((r) => r.name.trim() !== "" && spoken.includes(r.name.trim()));
    const roles = named
      .map((r) => (r.desc.trim() === "" ? r.name : `${r.name}：${r.desc.trim()}`))
      .filter((x) => x.trim() !== "");
    /* 只写人名模型不知道长什么样——把参考图的编号和名字对起来，它才知道该照哪张画脸。
       图数必须和 `refsFor` 一致（首帧占位 + 总数 6），否则 strict 校验直接报错。 */
    const faces = facesIn(spoken).slice(0, Math.max(0, MAX_REFS - refOffset));
    const cast =
      faces.length === 0
        ? ""
        : `${faces.map((f, i) => `参考图${refOffset + i + 1}是${f.name}`).join("，")}；这几张图就是本人的脸，全片五官、发型、衣服不得更换，也不得变成另一个人`;
    /* 声线不写进提示词也不递给模型：说了「参考音频是谁的声音」，它就会在画面里念出来。
       音色由配音那一侧拿角色卡里的声线去克隆，这里一个字都不提。 */
    const voiceNote = "";
    /* 镜头卡上写的景别/机位/运镜以前没进提示词，模型只能自己猜。
       只写一个「摇」它会大幅甩镜，所以把速度、幅度、不变向一并写进去。 */
    const move = (cam?.move ?? "").trim();
    const moveNote =
      move === "" || move === "固定"
        ? move === "固定"
          ? "运镜：固定机位，不要推拉摇移"
          : ""
        : `运镜：${move}，缓慢平稳，幅度不要太大，中途不要突然变向或变速`;
    const camNote = [
      cam?.size === undefined || cam.size.trim() === "" ? "" : `景别：${cam.size}`,
      cam?.angle === undefined || cam.angle.trim() === "" ? "" : `机位：${cam.angle}`,
      moveNote,
    ]
      .filter((x) => x !== "")
      .join("，");
    /* 首帧同时走两条：排在参考图第 1 位（见 `refsFor`）管「长得像」，
       另外单独递进节点的 `first_frame` 口（见 `StudioSessionView` 的 `firstFrame`）管「从这一帧开始」。
       所以这里可以直说「从首帧开始」；别写成「参考图1」——首帧不算 Picture 槽，
       那句话会被翻成 `<Picture 1>` 拉去对数量。 */
    const anchor =
      cam?.firstRel === undefined || cam.firstRel.trim() === ""
        ? ""
        : "这一镜从给定的首帧画面开始，人物、服装、光线和它保持一致，不要换人、不要换装、不要换光线";
    /* 时长写进去，模型才会把动作均匀铺满这几秒；不写就是开头一瞬做完剩下静止。
       有台词的镜另说：说话时长是台词定的，不能为了塞进镜头而加速——以前这里只写
       「N 秒内做完」，加上下面那句「不要加快」两边冲突，模型往往听前者。 */
    const secs = shotSec(cam?.dur);
    const pace =
      secs > 0
        ? `这一镜 ${secs} 秒，画面里的动作在这段时间里从头到尾连续走完，不要定格、不要循环、不要额外加速`
        : "";
    /* 真的一人都没有才算空镜：`who` 写了人就绝不能挂这句，否则模型只能画空气。 */
    const noPeople =
      named.length === 0 && (cam?.who ?? "").trim() === ""
        ? "本镜没有人物出场，画面里不要出现任何人"
        : "";
    /* 台词不再交给视频模型：一句话要走几秒是它自己派定的，镜头 5 秒装不下就只能把字压快，
       成片就是「又快又糊」。台词改由 IndexTTS2 单独合成、拼成片时当独立对白轨混进来
       （见 `studio-tts-comfy` 与 `concatShots` 的 `dubs`）。 */
    const lineText = line.replace(/\s+/g, " ").trim();
    const speaker = (cam?.who ?? "").trim() !== "" ? (cam?.who ?? "").trim() : (named[0]?.name ?? "");
    /* 旁白的画面里没人开口：以前写「让画外声音读出」会让镜头里的人张嘴追叙述句，
       口型跟不上就是一团。人声走独立轨后，这一句只说本镜不要发声。 */
    const narrator = /^(旁白|画外音|解说|内心|字幕)/u.test(speaker);
    const speak =
      lineText === ""
        ? "这一镜的音轨只保留环境音，不要出现对白、旁白与人声"
        : narrator
          ? "这一镜的音轨只保留环境音：画面里的人不要开口、嘴不要动，也不要出现任何朗读声"
          : `这一镜的音轨只保留环境音：${speaker === "" ? "画面里的人" : speaker}是正常说话的神态与口型（这句台词另有声道），但不要发出可听见的人声、不要念出任何台词、不要旁白、不要背景人声`;
    const head = [styleName, genre, ...roles, cast, voiceNote, gPrompt.replace(/\s+/g, " "), noPeople, speak]
      .map((x) => x.trim())
      .filter((x) => x !== "")
      .join("，");
    /* ①→⑦ 的顺序发出去：越靠前的段，模型给的权重越高。
       各段若已经整句写在 brief 里就不重复——拆镜给的 brief 本来就是「画面 + 动作」的整句，
       硬拼会变成复读。 */
    const norm = (t: string | undefined) => (t ?? "").replace(/[。\s]+$/u, "").trim();
    const baseText = norm(brief);
    /* ④ 场景：资产板上有同名场景卡就以卡为准——三十五镜引用同一段文字，才不会每镜各写一遍。
       找不到才用镜头自己写的那句。 */
    const sceneName = norm(cam?.scene);
    const sceneCard =
      sceneName === ""
        ? undefined
        : assets.scene.find((c) => {
            const n = c.name.trim();
            return n !== "" && (sceneName.includes(n) || n.includes(sceneName));
          });
    const sceneText =
      sceneCard === undefined
        ? sceneName
        : [sceneCard.name.trim(), norm(sceneCard.desc)].filter((x) => x !== "").join("：");
    /* ⑥⑦ 挂场景：同场每镜共用，镜头级写了就以镜头为准。 */
    const lightText = norm(cam?.light) === "" ? norm(sceneCard?.light) : norm(cam?.light);
    const soundText = norm(cam?.sound) === "" ? norm(sceneCard?.ambience) : norm(cam?.sound);
    const extra = [norm(cam?.action), norm(cam?.detail), sceneText, camNote, lightText, soundText].filter(
      (x) => x !== "" && !baseText.includes(x),
    );
    /* 首帧锚定和时长节奏写在最后：它们是技术约束，不是画面内容。 */
    const tail = [anchor, pace]
      .map((x) => x.trim())
      .filter((x) => x !== "")
      .join("。");
    const body = [head, baseText, ...extra, tail]
      .map((x) => x.trim().replace(/[。]+$/u, ""))
      .filter((x) => x !== "")
      .join("。");
    /* 禁忌：固定两条真·硬禁忌（文字水印、背景音乐）永远带，且写成「只有…」的正面句——
       少步数蒸馏模型对「不要出现 X」响应很弱，一口否定句堆九行，后面的正向要求也一起被稀释。
       用户框里填的其余内容原样接在后面，但不再统一套「不要出现：」前缀：
       那段里常写着身份与连续性（「王主管是微胖的中年男人」「项链是细银链小方钻」），
       被一个否定前缀领起来，反而变成模型要去避开的东西。 */
    const custom = gNegative.trim();
    const hard = [
      /字幕|水印|台标/.test(custom)
        ? ""
        : "画面里只有场景和人物本身，没有文字、字幕、水印、台标、时间码、平台 logo",
      /背景音乐/.test(custom) ? "" : "声音里只有环境音，没有台词声、人声与背景音乐",
    ].filter((x) => x !== "");
    const banText = [...hard, custom].filter((x) => x !== "").join("\n");
    return banText === "" ? body : `${body}\n${banText}`;
  };

  /** 一件事做成了就说一声：按钮有没有反应，全靠这行字。 */
  const say = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2600);
  };

  const activeShot = props.shots.find((s) => s.id === activeShotId) ?? props.shots[0];

  /** 放大预览：点缩略图或检查器里的成片就开这一层。 */
  const [zoom, setZoom] = useState<string | null>(null);

  /** 「全片 N 人」的名单：点开列全片角色，再点谁就放大谁。 */
  const [castPop, setCastPop] = useState(false);

  /** 这一镜已经落盘的几版（时间正序）：检查器里选一版定稿 */
  const insTakes = (activeShot?.variants ?? []).filter(
    (t): t is typeof t & { relPath: string } => t.state === "done" && t.relPath !== undefined,
  );
  /** 已应用（定稿）的那一版：标题上直接写第几版，后期拼片就用它；没应用时为 0 */
  const pickedNo = insTakes.findIndex((t) => t.picked) + 1;

  /**
   * 一镜反复重跑能积到十几二十版：默认只建最近 6 版，
   * 展开后也不是一条长龙——列在固定高度的格子里自己滚。
   */
  const TAKE_ROWS = 6;
  const [showAllTakes, setShowAllTakes] = useState(false);
  const olderCount = insTakes.length - TAKE_ROWS;
  const takeWindow =
    showAllTakes || olderCount <= 0
      ? insTakes.map((t, i) => ({ t, no: i + 1 }))
      : insTakes
          .slice(-TAKE_ROWS)
          .map((t, i) => ({ t, no: insTakes.length - TAKE_ROWS + i + 1 }));

  /* 换了一镜就别把上一镜的展开状态带过去 */
  useEffect(() => {
    setShowAllTakes(false);
  }, [activeShot?.id]);

  const doneCount = props.shots.filter((s) => s.relPath !== undefined).length;
  const epName = props.episodes.find((e) => e.id === props.episodePageId)?.name ?? "第 1 集";
  /** 在跑的镜（含重跑）：决定要不要开百分比脉冲。 */
  const runCount = props.shots.filter((s) => s.state === "run").length;
  /** 已经有片、又在跑的叫重跑；统计里不能和首次生成混着算。 */
  const rerunCount = props.shots.filter((s) => s.state === "run" && s.relPath !== undefined).length;
  const firstRunCount = runCount - rerunCount;
  /**
   * 生成中的百分比要跟着时间走：这里只挂一个 700ms 的脉冲，
   * 没镜在跑就不打开定时器（否则整个工作台每秒白白重渲染）。
   */
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (runCount === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 700);
    return () => window.clearInterval(id);
  }, [runCount]);
  const totalDur = props.shots.reduce((sum, s) => sum + shotSec(s.dur), 0);
  /* 剧本解析不便宜：跟着剧本变，不跟着心跳每秒重算一遍。 */
  const cast = useMemo(() => castNames(props.scriptText), [props.scriptText]);

  /**
   * 单镜配音：有台词、已成片的镜先在后台合好，放大预览时叠在画面上。
   * 出片拼接复用同一份，不再重新跑一遍 TTS。
   */
  const shotDubs = useShotDubs({
    projectId: props.projectId,
    epTag: episodeTag(epName, props.episodePageId),
    shots: props.shots,
    cards: assets.role,
  });
  /** 缩略图可能是这一镜的旧版本，配音跟着镜走，不跟着版本走。 */
  const dubByRel = useMemo(() => {
    const m: Record<string, string> = {};
    for (const s of props.shots) {
      const d = shotDubs[s.id];
      if (d === undefined) continue;
      if (s.relPath !== undefined && s.relPath !== "") m[s.relPath] = d;
      for (const v of s.variants ?? []) {
        if (v.relPath !== undefined && v.relPath !== "") m[v.relPath] = d;
      }
    }
    return m;
  }, [props.shots, shotDubs]);

  /**
   * 本镜参考：这一镜真会进生成的那几张脸，和 `refsFor` 同一套判断。
   * 以前固定列前两张，看着像“这镜带了这几个人”，实际发出去的是另一样。
   */
  const refChips = facesIn(`${activeShot?.brief ?? ""}\n${activeShot?.line ?? ""}`).map((f) => ({
    name: f.name,
    thumb: f.rel === "" ? undefined : f.rel,
  }));

  const cover = (props.cover ?? "").trim();

  useEffect(() => {
    if (activeShotId === null && props.shots.length > 0) setActiveShotId(props.shots[0]!.id);
  }, [activeShotId, props.shots]);

  /*
   * 点底部时间线换镜时，右栏跟着换，中间这列却留在原处：选中的那一镜在视口外，
   * 看着就像「点了没反应」。选中镜一变就把它的卡片拉进视野（已经在视野里则不动）。
   */
  useEffect(() => {
    if (activeShotId === null) return;
    const host = boardRef.current;
    if (host === null) return;
    const card = Array.from(host.querySelectorAll<HTMLElement>("[data-shot-id]")).find(
      (el) => el.dataset.shotId === activeShotId,
    );
    card?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }, [activeShotId, boardView]);

  /**
   * 本镜提示的框跟着内容长：固定三行时，两三句的提示只能滚着读。
   * 上限交给 CSS（超出才出滚动条），这里只把高度顶到内容那么高。
   */
  const promptBox = useRef<HTMLTextAreaElement | null>(null);
  const fitPromptBox = (): void => {
    const el = promptBox.current;
    if (el === null) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  };
  const shotBrief = activeShot?.brief ?? "";
  /* 换镜头、打字、右栏被拉宽都会改行数，三样都重算一遍。 */
  useEffect(() => {
    fitPromptBox();
    const el = promptBox.current;
    if (el === null) return;
    let lastW = el.clientWidth;
    const ro = new ResizeObserver(() => {
      /* 设高度也会回调，不拦就自己转圈；宽度没变就不用再量。 */
      if (el.clientWidth === lastW) return;
      lastW = el.clientWidth;
      fitPromptBox();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [draftShotLine, shotBrief, activeShot?.id]);

  return (
    <div className="v8 v8-studio" data-pane={step}>
      <header className="v8-st-head">
        <button type="button" className="v8-back" aria-label="返回" onClick={props.onBack}>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14.4 5.6 8 12l6.4 6.4" />
          </svg>
        </button>
        {/* 顶栏只说「这是哪部」；在哪个集由下面的分集列表和屏内标题决定，顶部不再重复。 */}
        <div className="v8-st-project is-static">
          <span
            className="v8-st-poster"
            style={
              cover === ""
                ? undefined
                : { backgroundImage: `url("${studioMediaUrl(cover)}")` }
            }
          />
          <span className="v8-st-ptxt">
            <b>{props.projectName}</b>
          </span>
        </div>
        {/* 题材 / 风格 / 画布 / 模型这些全片设定只在 01 定，顶栏不再摆一排重复的胶囊。 */}
        <div className="v8-st-actions">
          <button type="button" className="v8-ghost-btn" onClick={() => setStep("shots")}>
            3D 导演台
          </button>
          <button type="button" className="v8-ghost-btn" onClick={() => setStep("post")}>
            预览成片
          </button>
          <button type="button" className="v8-primary-btn" onClick={() => setStep("gen")}>
            批量生成
          </button>
        </div>
      </header>

      <div className="v8-st-steps">
        {V8_STEPS.map((s, i) => {
          const done = i < V8_STEPS.findIndex((x) => x.key === step);
          return (
            <Fragment key={s.key}>
              <button
                type="button"
                className={`v8-st-step${step === s.key ? " is-on" : ""}${done ? " is-done" : ""}`}
                data-step={s.key}
                onClick={() => setStep(s.key)}
              >
                <em>{String(i + 1).padStart(2, "0")}</em>
                <b>{s.label}</b>
              </button>
              {i < V8_STEPS.length - 1 ? (
                <span className={`v8-st-line${done ? " is-done" : ""}`} />
              ) : null}
            </Fragment>
          );
        })}
      </div>

      <div className="v8-st-stage">
        {step === "shots" ? (
          <div className="v8-st-body v8-st-pane is-on" data-pane="shots">
            <aside className="v8-st-scenes">
              <div className="v8-st-side-head">
                <span>分集</span>
                <button
                  type="button"
                  className="v8-ghost-add"
                  title="新建一集"
                  onClick={() => {
                    props.onAddEpisode();
                    say("已新建一集");
                  }}
                >
                  ＋
                </button>
              </div>
              {props.episodes.map((ep) => (
                <div
                  key={ep.id}
                  role="button"
                  tabIndex={0}
                  className={`v8-ep v8-sc-ep${ep.id === props.episodePageId ? " is-on" : ""}`}
                  title={`切到${ep.name}`}
                  onClick={() => {
                    if (ep.id !== props.episodePageId) props.onPickEpisode(ep.id);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && ep.id !== props.episodePageId) props.onPickEpisode(ep.id);
                  }}
                >
                  <b>{ep.name}</b>
                  <span>{ep.shots} 镜</span>
                  <i>{ep.shots === 0 ? "还没拆分镜" : `${ep.done} 已出片`}</i>
                </div>
              ))}
              <button
                type="button"
                className="v8-ep v8-ep-add"
                title="在末尾加一镜"
                onClick={() => {
                  props.onShotAdd({ brief: "补一个空镜：先定景别和时长", dur: 3 });
                  say("已在本集末尾加一镜");
                }}
              >
                ＋ 加一镜
              </button>

              <div className="v8-st-side-head" style={{ marginTop: 14 }}>
                <span>本集角色</span>
                <button
                  type="button"
                  className="v8-ghost-add"
                  title="从角色卡里挑本集角色"
                  onClick={() => setModal("cast")}
                >
                  +
                </button>
              </div>
              <div className="v8-st-cast">
                {castRoles.length > 0
                  ? castRoles.map((r) => (
                      <div
                        className={`v8-cast-card${r.rel === "" ? "" : " is-zoom"}`}
                        key={r.id}
                        role={r.rel === "" ? undefined : "button"}
                        tabIndex={r.rel === "" ? undefined : 0}
                        title={
                          r.desc.trim() === ""
                            ? r.rel === ""
                              ? r.name
                              : `${r.name}（点一下看大图）`
                            : `${r.name}：${plainDesc(r.desc)}${r.rel === "" ? "" : "（点一下看大图）"}`
                        }
                        style={
                          r.rel === "" ? undefined : { backgroundImage: `url(${studioMediaUrl(r.rel)})` }
                        }
                        onClick={() => {
                          if (r.rel !== "") setZoom(r.rel);
                          else setModal("cast");
                        }}
                        onKeyDown={(e) => {
                          if (e.key !== "Enter" && e.key !== " ") return;
                          if (r.rel !== "") setZoom(r.rel);
                          else setModal("cast");
                        }}
                      >
                        <span>{r.name}</span>
                      </div>
                    ))
                  : cast.map((name) => (
                      <div className="v8-cast-card is-guess" key={name} title="剧本里认出来的名字，还没绑角色卡">
                        <span>{name}</span>
                      </div>
                    ))}
                <div
                  className="v8-cast-card is-empty"
                  role="button"
                  tabIndex={0}
                  onClick={() => setModal("cast")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") setModal("cast");
                  }}
                >
                  <span>+ 角色</span>
                </div>
              </div>

              <div className="v8-st-side-head" style={{ marginTop: 14 }}>
                <span>画风</span>
              </div>
              <button type="button" className="v8-style-pill">
                <i />
                {props.styleName}
              </button>
            </aside>

            <main className="v8-st-board" ref={boardRef}>
              <div className="v8-board-head">
                <div>
                  <h2>{props.episodeTitle}</h2>
                  <p>
                    共 {props.shots.length} 镜 · 总时长 {totalDur} 秒 · 已出成片 {doneCount} 镜
                    {rerunCount > 0 ? ` · 重跑中 ${rerunCount} 镜` : ""}
                  </p>
                </div>
                <div className="v8-board-tools">
                  <button
                    type="button"
                    className={`v8-seg-mini${boardView === "board" ? " is-on" : ""}`}
                    onClick={() => setBoardView("board")}
                  >
                    故事板
                  </button>
                  <button
                    type="button"
                    className={`v8-seg-mini${boardView === "list" ? " is-on" : ""}`}
                    onClick={() => setBoardView("list")}
                  >
                    列表
                  </button>
                </div>
              </div>

              {boardView === "list" ? (
                <div className="v8-shot-list">
                  {props.shots.map((s) => {
                    const pct = shotRunPct(s, nowMs);
                    return (
                    <button
                      type="button"
                      key={s.id}
                      className={`v8-shot-row${activeShot?.id === s.id ? " is-active" : ""}`}
                      data-shot-id={s.id}
                      onClick={() => setActiveShotId(s.id)}
                      onContextMenu={(e) => openShotMenu(e, s.id)}
                    >
                      <em className="v8-shot-no">{String(s.no).padStart(2, "0")}</em>
                      <span className="v8-shot-row-b">
                        <b>{s.title}</b>
                        <i>{briefTail(s.brief)}</i>
                      </span>
                      <span className="v8-shot-row-m">{s.size ?? "中景"}</span>
                      <span className="v8-shot-row-m">{shotSec(s.dur)}s</span>
                      <span
                        className={`v8-shot-state ${STATE_CLS[s.state]}${shotRerun(s) ? " is-rerun" : ""}`}
                        title={
                          s.state === "run" && s.runStartedAt !== undefined
                            ? `已等 ${formatWait(nowMs - s.runStartedAt)}`
                            : undefined
                        }
                      >
                        {shotStateText(s, pct)}
                      </span>
                    </button>
                    );
                  })}
                  <button type="button" className="v8-shot-row v8-shot-add" onClick={() => props.onShotAdd()}>
                    ＋ 添加镜头
                  </button>
                </div>
              ) : (
              <div className="v8-shot-grid">
                {props.shots.map((s) => {
                  const pct = shotRunPct(s, nowMs);
                  return (
                  <button
                    type="button"
                    key={s.id}
                    className={`v8-shot${activeShot?.id === s.id ? " is-active" : ""}${s.state === "fail" ? " is-fail" : ""}`}
                    data-shot-id={s.id}
                    onClick={() => setActiveShotId(s.id)}
                    onContextMenu={(e) => openShotMenu(e, s.id)}
                  >
                    <span
                      className={`v8-shot-th${s.state === "run" ? " is-run" : ""}${shotIsVideo(s.relPath) ? " is-video" : ""}`}
                      style={
                        s.relPath === undefined || shotIsVideo(s.relPath)
                          ? undefined
                          : { backgroundImage: `url(${studioMediaUrl(s.relPath)})` }
                      }
                    >
                      {s.relPath !== undefined && shotIsVideo(s.relPath) ? (
                        <VideoThumb className="v8-shot-th-v" src={studioMediaUrl(s.relPath)} />
                      ) : null}
                      <em className="v8-shot-no">{String(s.no).padStart(2, "0")}</em>
                      <em className="v8-shot-dur">{shotSec(s.dur)}s</em>
                      {s.relPath === undefined ? (
                        s.state === "run" ? (
                          /* 百分比与等待时长已经写在底部徽标上了，缩略图里只留一条细进度线 */
                          <span className="v8-shot-run">
                            <span className="v8-shot-run-bar">
                              <em style={{ width: `${pct ?? 8}%` }} />
                            </span>
                          </span>
                        ) : (
                          <span className={`v8-shot-void${s.state === "fail" ? " is-fail" : ""}`}>
                            {s.state === "fail" ? (
                              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                                <path d="M12 8.5v5.2M12 17h.01" />
                                <circle cx="12" cy="12" r="8.4" />
                              </svg>
                            ) : null}
                            {s.state === "fail" ? <b>没出片</b> : null}
                            {s.state === "fail" ? <i>{shortFailure(s.error)}</i> : null}
                          </span>
                        )
                      ) : null}
                      <span
                        className={`v8-shot-state ${STATE_CLS[s.state]}${shotRerun(s) ? " is-rerun" : ""}`}
                        title={
                          s.state === "run" && s.runStartedAt !== undefined
                            ? `已等 ${formatWait(nowMs - s.runStartedAt)}`
                            : undefined
                        }
                      >
                        {shotStateText(s, pct)}
                      </span>
                      {/* 缩略图只是静帧，看不出能不能放：给一个真按钮，点开就是能播的那一层 */}
                      {s.relPath === undefined ? null : (
                        <span
                          className="v8-shot-play"
                          role="button"
                          tabIndex={-1}
                          title="预览这一版成片"
                          onClick={(e) => {
                            e.stopPropagation();
                            setZoom(s.relPath ?? null);
                          }}
                        >
                          <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                            <path d="M5.4 3.4v9.2L12.6 8z" />
                          </svg>
                        </span>
                      )}
                    </span>
                    <span className="v8-shot-body">
                      <span className="v8-shot-title">
                        <b>{s.title}</b>
                        <i>{[s.size, s.move].filter(Boolean).join(" · ") || "中景 · 固定"}</i>
                      </span>
                      <span className="v8-shot-line">{briefTail(s.brief)}</span>
                      {s.line !== "" ? <span className="v8-shot-who">{s.line}</span> : null}
                      {pct !== null ? (
                        <span className="v8-shot-bar">
                          <i style={{ width: `${pct}%` }} />
                        </span>
                      ) : null}
                    </span>
                  </button>
                  );
                })}

                {props.shots.length === 0 ? (
                  <div className="v8-shot-zero">
                    <b>这一场还没有镜头</b>
                    <p>到剧本屏点「拆成分镜」，我按台词和动作切；也可以先手动补一镜，把景别和时长定下来。</p>
                    <span className="v8-shot-zero-f">
                      <button type="button" className="v8-primary-btn" onClick={() => setStep("script")}>
                        去剧本拆成分镜
                      </button>
                      <button type="button" className="v8-ghost-btn" onClick={() => props.onShotAdd()}>
                        手动加一镜
                      </button>
                    </span>
                  </div>
                ) : (
                  <button type="button" className="v8-shot v8-shot-add" onClick={() => props.onShotAdd()}>
                    <span className="v8-shot-add-ic">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
                        <path d="M12 5.6v12.8M5.6 12h12.8" />
                      </svg>
                    </span>
                    <span className="v8-shot-add-t">添加镜头</span>
                  </button>
                )}
              </div>
              )}

              <div className="v8-st-summary">
                <div>
                  <b>{props.shots.length}</b>
                  <span>本场镜头</span>
                </div>
                <div>
                  <b>{totalDur}s</b>
                  <span>本场时长</span>
                </div>
                <div>
                  <b>{castRoles.length > 0 ? castRoles.length : cast.length}</b>
                  <span>出场角色</span>
                </div>
                <div>
                  <b>{doneCount}</b>
                  <span>已出成片</span>
                </div>
                {rerunCount > 0 ? (
                  <div>
                    <b>{rerunCount}</b>
                    <span>重跑中</span>
                  </div>
                ) : null}
                {firstRunCount > 0 ? (
                  <div>
                    <b>{firstRunCount}</b>
                    <span>生成中</span>
                  </div>
                ) : null}
              </div>
            </main>

            <aside className="v8-st-inspector">
              {activeShot === undefined ? (
                <div className="v8-ins-head">
                  <b className="v8-ins-title">还没有镜头</b>
                </div>
              ) : (
                <>
                  <div className="v8-ins-head">
                    <b className="v8-ins-title">
                      镜 {String(activeShot.no).padStart(2, "0")} · {activeShot.title}
                    </b>
                  </div>

                  {activeShot.state === "fail" && activeShot.error !== undefined ? (
                    <div className="v8-ins-err">
                      <b>这一镜没出片</b>
                      <span>{shortFailure(activeShot.error)}</span>
                      <button
                        type="button"
                        onClick={() => {
                          props.onGenerate(
                            withGlobal(activeShot.brief, firstOffset(activeShot.firstRel), activeShot.line, activeShot),
                            activeShot.id,
                            refsFor(activeShot),
                          );
                          say("重新排队这一镜");
                        }}
                      >
                        重试
                      </button>
                    </div>
                  ) : null}

                  <div className="v8-ins-grid">
                    <V8InsCell
                      label="景别"
                      value={activeShot.size ?? "中景"}
                      text={activeShot.size ?? "中景"}
                      options={V8_SIZE_OPTS}
                      onPick={(v) => {
                        props.onShotUpdate(activeShot.id, { size: v });
                        say(`景别改成${v}，下次生成时生效`);
                      }}
                    />
                    <V8InsCell
                      label="机位"
                      value={activeShot.angle ?? "平视"}
                      text={activeShot.angle ?? "平视"}
                      options={V8_ANGLE_OPTS}
                      onPick={(v) => {
                        props.onShotUpdate(activeShot.id, { angle: v });
                        say(`机位改成${v}，下次生成时生效`);
                      }}
                    />
                    <V8InsCell
                      label="运镜"
                      value={activeShot.move ?? "固定"}
                      text={activeShot.move ?? "固定"}
                      options={V8_MOVE_OPTS}
                      onPick={(v) => {
                        props.onShotUpdate(activeShot.id, { move: v });
                        say(`运镜改成${v}，下次生成时生效`);
                      }}
                    />
                    <V8InsCell
                      label="时长"
                      value={String(shotSec(activeShot.dur))}
                      text={`${shotSec(activeShot.dur)}s`}
                      options={V8_INS_DUR_OPTS.map((d) => ({ v: String(d), tip: durTip(d) }))}
                      onPick={(v) => {
                        props.onShotUpdate(activeShot.id, { dur: Number(v) });
                        say(`时长改成${v}s，下次生成时生效`);
                      }}
                    />
                  </div>

                  {/* 出了片的镜：一版一张缩略，点开是找个弹框播；用不用这一版，各版下面自己的「应用」说了算 */}
                  {insTakes.length === 0 ? null : (
                    <>
                      <span className="v8-ins-label">
                        本镜成片 · {insTakes.length} 版
                        {pickedNo > 0 ? ` · 已应用第 ${pickedNo} 版` : ""}
                      </span>
                      <div className={`v8-ins-takes${showAllTakes && olderCount > 0 ? " is-scroll" : ""}`}>
                        {takeWindow.map(({ t, no }) => (
                          <div
                            key={t.id}
                            className={`v8-ins-take${t.picked ? " is-picked" : ""}`}
                          >
                            <button
                              type="button"
                              className="v8-ins-take-th"
                              title="点开看这一版"
                              onClick={() => setZoom(t.relPath)}
                            >
                              {shotIsVideo(t.relPath) ? (
                                <VideoThumb className="v8-ins-take-v" src={studioMediaUrl(t.relPath)} />
                              ) : (
                                <img className="v8-ins-take-v" src={studioMediaUrl(t.relPath)} alt="" />
                              )}
                              <span className="v8-ins-take-no">第 {no} 版</span>
                            </button>
                            <button
                              type="button"
                              className={`v8-ins-take-act${t.picked ? " is-done" : ""}`}
                              disabled={t.picked}
                              onClick={() => {
                                if (props.onShotPick === undefined) {
                                  say("应用没接通，先在旧工作台里选");
                                  return;
                                }
                                props.onShotPick(activeShot.id, t.id);
                                say(`第 ${no} 版已应用，后期拼片就用它`);
                              }}
                            >
                              {t.picked ? "已应用" : "应用"}
                            </button>
                          </div>
                        ))}
                      </div>
                      {olderCount > 0 ? (
                        <button
                          type="button"
                          className="v8-ins-more"
                          onClick={() => setShowAllTakes((v) => !v)}
                        >
                          {showAllTakes
                            ? `收起，只看最近 ${TAKE_ROWS} 版`
                            : `展开更早的 ${olderCount} 版`}
                        </button>
                      ) : null}
                    </>
                  )}

                  <span className="v8-ins-label">首尾帧</span>
                  <div className="v8-ins-frames">
                    {/* 这格是「首帧」，不是本镜成片：以前拿 relPath 当背景，没出片就空着，
                        挂了首帧也看不见，所以看起来像首尾帧根本没接上。 */}
                    {activeShot.firstRel === undefined || activeShot.firstRel === "" ? (
                      <button
                        type="button"
                        className="v8-ins-frame is-empty"
                        title="挂一张首帧：出片时从这一帧开始，不走随机起幅"
                        onClick={() => {
                          void (async () => {
                            const picked = await pickStudioUpload("image");
                            const item = picked.items[0];
                            if (picked.canceled || item === undefined) return;
                            props.onShotUpdate(activeShot.id, { firstRel: item.rel });
                            say("首帧已挂上这一镜，出片从这一帧开始");
                          })();
                        }}
                      >
                        ＋ 首帧
                      </button>
                    ) : (
                      <div
                        className="v8-ins-frame is-zoom"
                        role="button"
                        tabIndex={0}
                        title="这一镜的首帧（点一下看大图）"
                        style={{ backgroundImage: `url(${studioMediaUrl(activeShot.firstRel)})` }}
                        onClick={() => setZoom(activeShot.firstRel ?? "")}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") setZoom(activeShot.firstRel ?? "");
                        }}
                      />
                    )}
                    {activeShot.lastRel === undefined ? (
                      <button
                        type="button"
                        className="v8-ins-frame is-empty"
                        onClick={() => {
                          void (async () => {
                            const picked = await pickStudioUpload("image");
                            const item = picked.items[0];
                            if (picked.canceled || item === undefined) return;
                            props.onShotUpdate(activeShot.id, { lastRel: item.rel });
                            say("尾帧已挂上这一镜");
                          })();
                        }}
                      >
                        ＋ 尾帧
                      </button>
                    ) : (
                      <div
                        className="v8-ins-frame"
                        style={{ backgroundImage: `url(${studioMediaUrl(activeShot.lastRel)})` }}
                      />
                    )}
                  </div>

                  <span className="v8-ins-label">本镜参考</span>
                  <div className="v8-ins-refs">
                    {refChips.length === 0 ? (
                      <span className="v8-ref-empty">空镜 · 不挂参考</span>
                    ) : (
                      refChips.map((r) => (
                        <span
                          className={`v8-ref-chip${r.thumb === undefined ? "" : " is-zoom"}`}
                          key={r.name}
                          role={r.thumb === undefined ? undefined : "button"}
                          tabIndex={r.thumb === undefined ? undefined : 0}
                          title={r.thumb === undefined ? `${r.name}（还没给定妆图）` : `${r.name}（点一下看大图）`}
                          onClick={() => {
                            if (r.thumb !== undefined) setZoom(r.thumb);
                          }}
                          onKeyDown={(e) => {
                            if (r.thumb === undefined) return;
                            if (e.key === "Enter" || e.key === " ") setZoom(r.thumb);
                          }}
                        >
                          <i
                            style={
                              r.thumb === undefined
                                ? undefined
                                : { backgroundImage: `url(${studioMediaUrl(r.thumb)})` }
                            }
                          />
                          {r.name}
                        </span>
                      ))
                    )}
                    {castRoles.length > refChips.length ? (
                      <button
                        type="button"
                        className="v8-ref-more"
                        title="全片还有这几位没在这一镜出场，点开看看"
                        onClick={() => setCastPop(true)}
                      >
                        全片 {castRoles.length} 人
                      </button>
                    ) : null}
                  </div>

                  <div className="v8-ins-prompt">
                    <label>本镜提示</label>
                    <textarea
                      ref={promptBox}
                      rows={3}
                      value={draftShotLine === "" ? activeShot.brief : draftShotLine}
                      onChange={(e) => setDraftShotLine(e.target.value)}
                      onBlur={() => {
                        if (draftShotLine !== "" && draftShotLine !== activeShot.brief) {
                          props.onShotUpdate(activeShot.id, { brief: draftShotLine });
                          say(`镜 ${String(activeShot.no).padStart(2, "0")} 的提示已保存`);
                        }
                        setDraftShotLine("");
                      }}
                    />
                  </div>

                  <div className="v8-ins-actions v8-ins-edit">
                    <button
                      type="button"
                      className="v8-ghost-btn"
                      onClick={() => {
                        const parts = activeShot.brief.split(/(?<=[，。！？；])/);
                        if (parts.length < 2) {
                          say("这句没有可拆的句读，先加个逗号再拆");
                          return;
                        }
                        const half = Math.ceil(parts.length / 2);
                        const head = parts.slice(0, half).join("");
                        const tail = parts.slice(half).join("");
                        props.onShotUpdate(activeShot.id, { brief: head });
                        props.onShotAdd({ brief: tail, dur: Math.max(2, Math.round(shotSec(activeShot.dur) / 2)) });
                        say("已拆成两镜，后半镜接在本场末尾");
                      }}
                    >
                      拆成两镜
                    </button>
                    <button
                      type="button"
                      className="v8-ghost-btn"
                      onClick={() => {
                        props.onShotRemove(activeShot.id);
                        setActiveShotId(null);
                        say(`镜 ${String(activeShot.no).padStart(2, "0")} 已删除，后面的镜号递补`);
                      }}
                    >
                      删除本镜
                    </button>
                  </div>

                  <div className="v8-ins-actions">
                    {/* 「局部重拍」是拿已有成片重做，没出过片时没东西可重拍，就不摆这个按钮 */}
                    {activeShot.relPath === undefined ? null : (
                      <button
                        type="button"
                        className="v8-ghost-btn"
                        disabled={activeShot.state === "run"}
                        onClick={() => {
                          if (activeShot.relPath === undefined) {
                            say("这一镜还没出片，没有帧可以改");
                            return;
                          }
                          setReframe({ shotId: activeShot.id, shotNo: activeShot.no, videoRel: activeShot.relPath });
                        }}
                      >
                        局部重拍
                      </button>
                    )}
                    <button
                      type="button"
                      className={activeShot.state === "run" ? "v8-ghost-btn" : "v8-primary-btn"}
                      onClick={() => {
                        /* 生成中不再是一块点不动的死按钮：点它就是停这一镜。 */
                        if (activeShot.state === "run") {
                          props.onStopShot(activeShot.id);
                          say(activeShot.runQueued === true ? "已取消排队" : "已停止这一镜");
                          return;
                        }
                        /* 点了就得有动静：要么真的排上单，要么把「为什么没排」说出来。
                           以前这一路失败/被去重都是静默 return，看着就像按钮坏了。
                           同步抛错也要接住，否则控制台之外一片安静，还是像点了没反应。 */
                        say("正在提交…");
                        try {
                          void Promise.resolve(
                            props.onGenerate(
                              withGlobal(activeShot.brief, firstOffset(activeShot.firstRel), activeShot.line, activeShot),
                              activeShot.id,
                              refsFor(activeShot),
                            ),
                          )
                            .then((jobId) => {
                              if (jobId === undefined) {
                                say("没提交上：这一镜已经有一单在跑/排着队，或刚点过（3 秒内重复点击会被忽略）");
                                return;
                              }
                              /* 提交只是排上队，真正成不成得看这单自己的结果：
                                 之前一律说「已提交」，失败也被盖成听起来成功了。 */
                              const job = jobsOf().find((j) => j.id === jobId);
                              if (job?.status === "failed") {
                                say(`没出成：${job.error ?? "生成失败"}`);
                              } else if (job?.status === "canceled") {
                                say("已停止这一镜");
                              } else if (job?.status === "done") {
                                say("出片完成，可去下一镜");
                              } else {
                                say("已提交出片，排在队列后面");
                              }
                            })
                            .catch((e: unknown) => {
                              say(`重新生成没提交上：${e instanceof Error ? e.message : String(e)}`);
                            });
                        } catch (e) {
                          say(`重新生成没提交上：${e instanceof Error ? e.message : String(e)}`);
                        }
                      }}
                    >
                      {activeShot.state === "run"
                        ? activeShot.runQueued === true
                          ? "取消排队"
                          : activeShot.relPath === undefined
                            ? "停止生成"
                            : "停止重跑"
                        : activeShot.relPath === undefined
                          ? "生成这一镜"
                          : "重新生成"}
                    </button>
                  </div>
                </>
              )}
            </aside>
          </div>
        ) : (
          <StepPane
            step={step}
            shots={props.shots}
            episodeShots={props.episodeShots}
            scriptText={props.scriptText}
            onScriptChange={props.onScriptChange}
            projectName={props.projectName}
            episodeName={epName}
            episodes={props.episodes}
            episodePageId={props.episodePageId}
            onPickEpisode={props.onPickEpisode}
            onAddEpisode={props.onAddEpisode}
            onRemoveEpisode={props.onRemoveEpisode}
            canRemoveEpisode={props.canRemoveEpisode}
            onImportEpisodes={props.onImportEpisodes}
            projectId={props.projectId}
            ratio={ratio}
            resolution={resolution}
            fps={fps}
            genre={genre}
            styleName={styleName}
            model={props.model}
            onModelChange={(m) => {
              if (props.onModelChange === undefined) {
                say(`当前环境不支持在这里切模型（${m}）`);
                return;
              }
              props.onModelChange(m);
              say(`已切到 ${m}`);
            }}
            onGenerate={(brief, id) => {
              const shot = props.shots.find((s) => s.id === id);
              return props.onGenerate(
                withGlobal(brief, firstOffset(shot?.firstRel), shot?.line, shot),
                id,
                refsFor(shot, brief),
              );
            }}
            onSplitShots={props.onSplitShots}
            onShotAdd={props.onShotAdd}
            onShotUpdate={props.onShotUpdate}
            onBatchGenerate={(items, opts) =>
              props.onBatchGenerate(
                items.map((it) => {
                  /* 跨集勾选时这一镜不在当前页：得去它自己那一集里找首帧与台词。 */
                  const shot =
                    it.pageId === undefined || it.pageId === props.episodePageId
                      ? props.shots.find((s) => s.id === it.id)
                      : (props.episodeShots.find((e) => e.pageId === it.pageId)?.shots ?? []).find(
                          (s) => s.id === it.id,
                        );
                  return {
                    ...it,
                    prompt: withGlobal(it.prompt, firstOffset(shot?.firstRel), shot?.line, shot),
                    refs: refsFor(shot, it.prompt),
                  };
                }),
                opts,
              )
            }
            onBatchStop={props.onBatchStop}
            onExportScript={props.onExportScript}
            onOpenSpec={(kind) => setModal(kind)}
            assets={assets}
            onAssets={setAssets}
            gPrompt={gPrompt}
            gNegative={gNegative}
            onGlobal={(patch) => {
              if (patch.prompt !== undefined) setGPrompt(patch.prompt);
              if (patch.negative !== undefined) setGNegative(patch.negative);
            }}
            say={say}
            onGoStep={(s) => setStep(s)}
          />
        )}

        <StudioV8AiPanel
          episodeTitle={props.episodeTitle}
          stepLabel={V8_STEPS.find((s) => s.key === step)?.label ?? "分镜"}
          shotBrief={activeShot === undefined ? undefined : activeShot.brief}
          onSay={say}
        />
      </div>

      {/* 成片时间线只在真看镜头的屏上出现（分镜 / 生成）；
          设定、资产、剧本阶段它只是一条占地的横条，后期屏自己有镜头条。 */}
      {props.shots.length === 0 || step === "setup" || step === "script" || step === "assets" || step === "post" ? null : (
      <footer className="v8-st-timeline">
        <div className="v8-tl-head">
          <span>成片时间线</span>
          <i>
            {fmt(totalDur)} · {props.shots.length} 镜 · {ratio}
          </i>
        </div>
        <div className="v8-tl-track">
          {props.shots.map((s, i) => (
              <button
                type="button"
                key={s.id}
                className={`v8-tl-clip ${s.state === "done" ? "done" : s.state === "run" ? "run" : "wait"}${activeShotId === s.id ? " is-on" : ""}`}
                style={{ flex: Math.max(1, shotSec(s.dur)) }}
                title={`镜 ${String(i + 1).padStart(2, "0")} · ${fmt(shotSec(s.dur))}　点击去看这一镜`}
                onClick={() => {
                  setActiveShotId(s.id);
                  setStep("shots");
                }}
              >
                {/* 镜多的时候一块只有十几像素，写镜号就会流血成一排乱码：只给色块，数看 title。 */}
                {props.shots.length > 24 ? null : (
                  <span className="v8-tl-no">{String(i + 1).padStart(2, "0")}</span>
                )}
              </button>
            ))}
        </div>
      </footer>
      )}

      {toast === null ? null : <div className="v8-toast">{toast}</div>}

      {shotMenu === null ? null : (
        <>
          <div
            className="v8-menu-veil"
            onPointerDown={() => setShotMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setShotMenu(null);
            }}
          />
          <div
            className="v8-shot-menu"
            role="menu"
            style={{
              left: shotMenu.x,
              top: shotMenu.y,
              transform: `translate(${shotMenu.x > window.innerWidth - 184 ? "-100%" : "0"}, ${
                shotMenu.y > window.innerHeight - 150 ? "-100%" : "0"
              })`,
            }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const id = shotMenu.id;
                setShotMenu(null);
                if (props.onShotInsert === undefined) {
                  props.onShotAdd();
                  return;
                }
                props.onShotInsert(id, "before");
              }}
            >
              左边插一镜
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const id = shotMenu.id;
                setShotMenu(null);
                if (props.onShotInsert === undefined) {
                  props.onShotAdd();
                  return;
                }
                props.onShotInsert(id, "after");
              }}
            >
              右边插一镜
            </button>
            <i className="v8-shot-menu-sep" />
            <button
              type="button"
              role="menuitem"
              className="is-danger"
              onClick={() => {
                props.onShotRemove(shotMenu.id);
                setShotMenu(null);
                setToast("已删除这一镜，后面的镜号递补");
              }}
            >
              删除这一镜
            </button>
          </div>
        </>
      )}

      {modal === "genre" ? (
        <V8GenreModal
          value={genre}
          onPick={(name) => {
            setGenre(name);
            props.onSpecChange?.({ genre: name });
          }}
          onClose={() => setModal(null)}
        />
      ) : null}
      {modal === "style" ? (
        <V8StyleModal
          value={styleName}
          onPick={(name) => {
            setStyleName(name);
            props.onSpecChange?.({ style: name });
          }}
          onClose={() => setModal(null)}
        />
      ) : null}
      {modal === "canvas" ? (
        <V8CanvasModal
          ratio={ratio}
          resolution={resolution}
          fps={fps}
          onPick={(v) => {
            setRatio(v.ratio);
            setResolution(v.resolution);
            setFps(v.fps);
            props.onCanvasChange?.({ ratio: v.ratio, resolution: v.resolution, fps: v.fps });
          }}
          onClose={() => setModal(null)}
        />
      ) : null}
      {modal === "cast" ? (
        <V8CastModal
          rows={assets.role}
          picked={castIds}
          onPick={(ids) =>
            setCastByEp((prev) => ({ ...prev, [props.episodePageId]: [...ids] }))
          }
          onGoAssets={() => {
            setModal(null);
            setStep("assets");
          }}
          onClose={() => setModal(null)}
        />
      ) : null}
      {zoom === null ? null : (
        <MediaLightbox rel={zoom} dubRel={dubByRel[zoom]} onClose={() => setZoom(null)} />
      )}
      {castPop ? (
        <div
          className="v8-castpop"
          role="dialog"
          aria-label="全片角色"
          onClick={() => setCastPop(false)}
        >
          <div className="v8-castpop-box" onClick={(e) => e.stopPropagation()}>
            <div className="v8-castpop-head">
              <b>全片角色</b>
              <span>{castRoles.length} 人 · 点一张看大图</span>
              <button
                type="button"
                className="v8-castpop-x"
                title="关闭"
                onClick={() => setCastPop(false)}
              >
                ✕
              </button>
            </div>
            <div className="v8-castpop-grid">
              {castRoles.map((r) => (
                <button
                  type="button"
                  className="v8-castpop-item"
                  key={r.id}
                  title={r.desc.trim() === "" ? r.name : `${r.name}：${plainDesc(r.desc)}`}
                  style={
                    r.rel === "" ? undefined : { backgroundImage: `url(${studioMediaUrl(r.rel)})` }
                  }
                  onClick={() => {
                    setCastPop(false);
                    if (r.rel === "") setModal("cast");
                    else setZoom(r.rel);
                  }}
                >
                  <span>{r.name}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}
      {reframe === null ? null : (
        <V8ReframeModal
          shotId={reframe.shotId}
          shotNo={reframe.shotNo}
          videoRel={reframe.videoRel}
          onClose={() => setReframe(null)}
          onRerun={(frameRel) => {
            const id = reframe.shotId;
            setReframe(null);
            if (props.onReframeRerun === undefined) {
              say("这里还没接上重拍，成片不会变");
              return;
            }
            props.onReframeRerun(id, frameRel);
          }}
        />
      )}
    </div>
  );
}

/** 设定 / 资产 / 剧本 / 生成 / 后期：结构照原型，内容接真实数据 */
function StepPane(props: {
  onImportEpisodes?: V8WorkbenchProps["onImportEpisodes"];
  projectId: string;
  step: V8Step;
  shots: readonly DramaShot[];
  /** 每集一份镜头表：生成屏的手风琴用它一次铺开全剧，勾选可跨集 */
  episodeShots: readonly { pageId: string; name: string; shots: readonly DramaShot[] }[];
  scriptText: string;
  onScriptChange: (text: string) => void;
  projectName: string;
  episodeName: string;
  episodes: readonly { id: string; name: string; shots: number; done: number }[];
  episodePageId: string;
  onPickEpisode: (pageId: string) => void;
  onAddEpisode: () => void;
  onRemoveEpisode: (pageId: string) => void;
  canRemoveEpisode: boolean;
  ratio: string;
  resolution: string;
  fps: number;
  genre: string;
  styleName: string;
  model: string;
  /**
   * `refs` 是这一镜出场人物的定妆图（工作区相对路径），顺序与提示词里的编号一致。
   * 不给就是老行为：只用画面上挂的参考。
   */
  onGenerate: (prompt: string, shotId?: string, refs?: readonly string[]) => void | string | undefined | Promise<string | undefined>;
  onSplitShots: (text: string, picked?: readonly ShotSeed[]) => number;
  onShotAdd: (seed?: V8ShotPatch) => void;
  onShotUpdate: (id: string, patch: V8ShotPatch) => void;
  onBatchGenerate: (
    items: readonly { id: string; prompt: string; refs?: readonly string[]; pageId?: string }[],
    opts?: { keyframes?: boolean; relay?: boolean },
  ) => void;
  onBatchStop: () => void;
  onExportScript: (text: string) => void;
  onModelChange?: (model: string) => void;
  onResolutionChange?: (resolution: string) => void;
  /** 设定屏的「更换」直接开顶部那三个弹层 */
  onOpenSpec?: (kind: V8SpecModalKey) => void;
  assets: AssetBoard;
  onAssets: (updater: (prev: AssetBoard) => AssetBoard) => void;
  gPrompt: string;
  gNegative: string;
  onGlobal: (patch: { prompt?: string; negative?: string }) => void;
  say: (msg: string) => void;
  onGoStep: (step: V8Step) => void;
}) {
  const common = {
    genre: props.genre === "" ? "未选题材" : props.genre,
    styleName: props.styleName === "" ? "未选风格" : props.styleName,
    ratio: props.ratio,
    resolution: props.resolution,
    model: props.model,
    onModelChange: props.onModelChange,
    onResolutionChange: props.onResolutionChange,
    fps: props.fps,
    shots: props.shots,
    episodeShots: props.episodeShots,
    scriptText: props.scriptText,
    onScriptChange: props.onScriptChange,
    onGenerate: props.onGenerate,
    onSplitShots: props.onSplitShots,
    onShotAdd: props.onShotAdd,
    onShotUpdate: props.onShotUpdate,
    onBatchGenerate: props.onBatchGenerate,
    onBatchStop: props.onBatchStop,
    onExportScript: props.onExportScript,
    onOpenSpec: props.onOpenSpec,
    assets: props.assets,
    onAssets: props.onAssets,
    gPrompt: props.gPrompt,
    gNegative: props.gNegative,
    onGlobal: props.onGlobal,
    say: props.say,
    onGoStep: props.onGoStep,
    episodeName: props.episodeName,
    episodes: props.episodes,
    episodePageId: props.episodePageId,
    onPickEpisode: props.onPickEpisode,
    onAddEpisode: props.onAddEpisode,
    onRemoveEpisode: props.onRemoveEpisode,
    canRemoveEpisode: props.canRemoveEpisode,
    onImportEpisodes: props.onImportEpisodes,
    projectId: props.projectId,
  };
  switch (props.step) {
    case "setup":
      return <SetupPane {...common} />;
    case "script":
      return <ScriptPane {...common} />;
    case "assets":
      return <AssetsPane {...common} />;
    case "gen":
      return <GenPane {...common} />;
    case "post":
      return <PostPane {...common} />;
    default:
      return null;
  }
}

/** 秒 → mm:ss */
function fmt(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * 本集角色：从剧本里认名字（人物表 + 正文里真开口的人）。
 * 以前是把台词按标点切开取 6 字以内的片段，一句「伴娘快点，站我左边。」
 * 就变成「伴娘快点」「站我左边。」两个假角色，自动拆分镜后整栏全是句子碎片。
 * 这张表只是「还没挑角色卡」时的底；挑了就以挑选为准。
 */
/** 不是角色的「说话人」：旁白/字幕这类别建成角色卡，否则要一张永远不会出镜的定妆图。 */
const NOT_CAST = new Set(["旁白", "字幕", "画外音", "旁白者", "众人", "群演", "大家", "他", "她"]);

function castNames(scriptText: string | undefined): string[] {
  if (typeof scriptText !== "string" || scriptText.trim() === "") return [];
  return castInEpisode(scriptText).slice(0, 4);
}
