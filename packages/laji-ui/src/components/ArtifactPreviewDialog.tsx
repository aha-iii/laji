import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { useT } from "../i18n";
import {
  MIN_ZOOM,
  RESET_VIEW,
  clampImageView,
  zoomByFactor,
  zoomToView,
  type ImageView,
  type StageSize,
} from "../image-zoom";

import { Markdown } from "./Markdown";

/** 预览的对象：产物面板里的一张卡，或 (将来) 变更列表点进来的一个文件。 */
export interface ArtifactPreviewTarget {
  name: string;
  path: string;
  badge: string;
}

/** 宿主读出来的文本内容（`files:read` 的形状）。 */
export interface ArtifactTextPreview {
  content: string;
  truncated: boolean;
  binary: boolean;
}

type PreviewKind = "image" | "video" | "audio" | "pdf" | "html" | "markdown" | "text" | "other";

const BY_EXT: Record<string, PreviewKind> = {
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  bmp: "image",
  ico: "image",
  svg: "image",
  mp4: "video",
  webm: "video",
  mov: "video",
  m4v: "video",
  mp3: "audio",
  wav: "audio",
  ogg: "audio",
  m4a: "audio",
  flac: "audio",
  pdf: "pdf",
  html: "html",
  htm: "html",
  md: "markdown",
  markdown: "markdown",
  txt: "text",
  log: "text",
  json: "text",
  yml: "text",
  yaml: "text",
  toml: "text",
  csv: "text",
  ts: "text",
  tsx: "text",
  js: "text",
  jsx: "text",
  mjs: "text",
  cjs: "text",
  css: "text",
  scss: "text",
  sh: "text",
  bash: "text",
  zsh: "text",
  fish: "text",
  bat: "text",
  cmd: "text",
  ps1: "text",
  psm1: "text",
  psd1: "text",
  vbs: "text",
  lua: "text",
  rb: "text",
  php: "text",
  pl: "text",
  c: "text",
  h: "text",
  cc: "text",
  cpp: "text",
  hpp: "text",
  cs: "text",
  kt: "text",
  swift: "text",
  dart: "text",
  vue: "text",
  svelte: "text",
  xml: "text",
  gradle: "text",
  properties: "text",
  tf: "text",
  hcl: "text",
  proto: "text",
  diff: "text",
  patch: "text",
  tex: "text",
  rst: "text",
  lock: "text",
  py: "text",
  rs: "text",
  go: "text",
  java: "text",
  sql: "text",
  ini: "text",
  conf: "text",
  env: "text",
};

/** 名字里没有扩展名时（`Makefile`、`Dockerfile`、`.gitignore`）也当文本看。 */
const TEXT_NAMES = new Set([
  "makefile",
  "dockerfile",
  "readme",
  "license",
  "procfile",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".dockerignore",
]);

/** 弹框尺寸：默认值与 CSS 里的一致，拖动时用来算基准与下限。 */
const DEFAULT_W = 880;
const DEFAULT_H = 560;
const MIN_W = 420;
const MIN_H = 280;

/** 滚轮一格缩多少：指数缩放，快慢在不同倍率下手感一致。 */
const ZOOM_RATE = 0.0016;
/** 双击放大到多少：能看清截屏里的小字，又不至于一下跳得找不着北。 */
const DOUBLE_CLICK_ZOOM = 2.5;

export function previewKindOf(name: string): PreviewKind {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return TEXT_NAMES.has(name.toLowerCase()) ? "text" : "other";
  return BY_EXT[name.slice(dot + 1).toLowerCase()] ?? "other";
}

function needsText(kind: PreviewKind): boolean {
  /* 认不出的扩展名（`.ps1` 这种表里没列到的）也照样读一遍文本：二进制由 `files:read`
     自己报，读不出来再退回「不能预览」。少了这一条，这类文件会永远停在「正在读取」。 */
  return kind === "markdown" || kind === "text" || kind === "other";
}

interface Props {
  item: ArtifactPreviewTarget;
  /** 工作区相对路径 → 可给 img/video/iframe 用的 URL（宿主的 laji-media:）。 */
  mediaSrc?(rel: string): string;
  /** 读文本内容；读不到返回 null。 */
  loadText?(path: string): Promise<ArtifactTextPreview | null>;
  onOpenFile?(path: string): void;
  onRevealPath?(path: string): void;
  onOpenInBrowser?(rel: string): void;
  onClose(): void;
}

/**
 * 产物预览弹框。
 *
 * 之前产物卡点下去只有两条路：进编辑器（`.sh` 打开就是源码）或者交给系统浏览器。
 * 但面板里绝大多数东西是「看一眼就行」的成品 —— html 渲染成什么样、pdf 第几页、
 * md 排版对不对。所以统一成就地弹框：能渲染的就渲染（图片/视频/音频/pdf/html/md），
 * 其余文本按源码显示。头部只留窗口动作（全屏 / 缩小 / ×），
 * 打开、定位这些「换一个程序去看」的动作留在产物卡右键菜单里，不在弹框上抢位置。
 */
export function ArtifactPreviewDialog({
  item,
  mediaSrc,
  loadText,
  onOpenFile,
  onRevealPath,
  onOpenInBrowser,
  onClose,
}: Props) {
  const t = useT();
  const kind = useMemo(() => previewKindOf(item.name), [item.name]);
  const src = mediaSrc?.(item.path);
  const [text, setText] = useState<ArtifactTextPreview | null>(null);
  const [failed, setFailed] = useState(false);

  /** 全屏就把遮罩内边距也收掉，否则四周会留一圈 40px 的假边框。 */
  const [maximized, setMaximized] = useState(false);
  /** Markdown 目录大纲：全屏默认展开，非全屏默认收起，手动切换后记住选择。 */
  const [tocPref, setTocPref] = useState<boolean | null>(null);
  const [tocItems, setTocItems] = useState<Array<{ id: string; level: number; text: string }>>([]);
  const [activeTocId, setActiveTocId] = useState<string | null>(null);
  const docRef = useRef<HTMLDivElement>(null);
  const showToc = tocPref ?? maximized;
  /** 用户拖出来的尺寸；null = 还没拖过，用 CSS 给的默认尺寸。 */
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const resizing = useRef<{ x: number; y: number; w: number; h: number } | null>(null);

  /** 图片的缩放/平移。合成一个 state：倍率与偏移各自更新会闪出一帧错位。 */
  const [view, setView] = useState<ImageView>(RESET_VIEW);
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const panning = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);

  // 换一张图就回到「刚好装进去」，不能带着上一张的倍率看下一张。
  useEffect(() => {
    setView(RESET_VIEW);
  }, [item.path]);

  /** 舞台 + 图的实际尺寸：平移上限要按图算——图本来比舞台小时不该有可拖量。 */
  const stageBox = (): StageSize | null => {
    const el = stageRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return {
      width: rect.width,
      height: rect.height,
      imageWidth: imgRef.current?.offsetWidth,
      imageHeight: imgRef.current?.offsetHeight,
    };
  };

  /** 滚轮缩放以指针为锚点：指针下那一点不动，人才知道自己在放大哪一块。
   *  直接用原生监听：React 的 onWheel 是 passive 的，preventDefault 会被忽略，
   *  页面接着滚、预览层也跟着滑。 */
  useEffect(() => {
    if (kind !== "image" || !src) return;
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      // 触控板的横滑不算缩放，留给浏览器。
      if (!e.ctrlKey && Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const px = e.clientX - (rect.left + rect.width / 2);
      const py = e.clientY - (rect.top + rect.height / 2);
      const box = stageBox();
      if (!box) return;
      setView((prev) =>
        zoomByFactor(
          prev,
          Math.exp(-e.deltaY * ZOOM_RATE),
          { x: px, y: py },
          box,
        ),
      );
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [kind, src, item.path]);

  const onStageDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (view.z <= MIN_ZOOM + 0.001) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    panning.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
  };

  const onStageMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const start = panning.current;
    if (!start) return;
    setView((prev) =>
      clampImageView(
        { z: prev.z, x: start.vx + (e.clientX - start.x), y: start.vy + (e.clientY - start.y) },
        stageBox(),
      ),
    );
  };

  const onStageUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    panning.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  /** 双击：放大到 2.5× 看细节，再双击回到整张 —— 比找百分比数字快。 */
  const onStageDouble = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (view.z > MIN_ZOOM + 0.001) {
      setView(RESET_VIEW);
      return;
    }
    const rect = stageRef.current?.getBoundingClientRect();
    const box = stageBox();
    if (!rect || !box) return;
    const px = e.clientX - (rect.left + rect.width / 2);
    const py = e.clientY - (rect.top + rect.height / 2);
    setView(zoomToView(RESET_VIEW, DOUBLE_CLICK_ZOOM, { x: px, y: py }, box));
  };

  /** 缩小：每次小 15%，到底就停。全屏时点它就是「退出全屏并小一档」，
   *  和窗口标题栏的最小化一样，不猜他要多小。 */
  const shrink = () => {
    const rect = cardRef.current?.getBoundingClientRect();
    const w = size?.w ?? rect?.width ?? DEFAULT_W;
    const h = size?.h ?? rect?.height ?? DEFAULT_H;
    setMaximized(false);
    setSize({
      w: Math.max(MIN_W, Math.round(w * 0.85)),
      h: Math.max(MIN_H, Math.round(h * 0.85)),
    });
  };

  const onGripDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = cardRef.current?.getBoundingClientRect();
    if (!rect) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    resizing.current = { x: e.clientX, y: e.clientY, w: rect.width, h: rect.height };
    setMaximized(false);
  };

  const onGripMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = resizing.current;
    if (!start) return;
    setSize({
      w: Math.max(MIN_W, Math.round(start.w + (e.clientX - start.x))),
      h: Math.max(MIN_H, Math.round(start.h + (e.clientY - start.y))),
    });
  };

  const onGripUp = (e: React.PointerEvent<HTMLDivElement>) => {
    resizing.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  useEffect(() => {
    if (!needsText(kind)) return;
    if (!loadText) {
      setFailed(true);
      return;
    }
    let alive = true;
    setText(null);
    setFailed(false);
    void loadText(item.path).then((result) => {
      if (!alive) return;
      if (result === null) setFailed(true);
      else setText(result);
    });
    return () => {
      alive = false;
    };
  }, [item.path, kind, loadText]);

  useEffect(() => {
    if (kind !== "markdown" || !text?.content) {
      setTocItems([]);
      setActiveTocId(null);
      return;
    }
    const root = docRef.current;
    if (!root) return;
    const headings = Array.from(root.querySelectorAll("h1, h2, h3"));
    const items = headings
      .map((el, idx) => {
        const label = el.textContent?.trim() ?? "";
        if (!label) return null;
        const id = `nd-pv-h-${idx}`;
        el.setAttribute("data-toc-id", id);
        const level = Number(el.tagName.slice(1)) || 2;
        return { id, level, text: label };
      })
      .filter((x): x is { id: string; level: number; text: string } => x !== null);
    setTocItems(items);
    setActiveTocId(items[0]?.id ?? null);
  }, [kind, text?.content]);

  const jumpToHeading = (id: string) => {
    const root = docRef.current;
    if (!root) return;
    const target = root.querySelector(`[data-toc-id="${id}"]`);
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      setActiveTocId(id);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const body = (() => {
    if (kind === "image") {
      if (!src) return <Fallback />;
      return (
        <div
          ref={stageRef}
          className={`nd-pv-stage${view.z > MIN_ZOOM + 0.001 ? " is-zoomed" : ""}`}
          title={t("artifacts.preview.zoomHint")}
          onPointerDown={onStageDown}
          onPointerMove={onStageMove}
          onPointerUp={onStageUp}
          onPointerCancel={onStageUp}
          onDoubleClick={onStageDouble}
        >
          <img
            ref={imgRef}
            className="nd-pv-image"
            src={src}
            alt={item.name}
            draggable={false}
            style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.z})` }}
          />
        </div>
      );
    }
    if (kind === "video") {
      return src ? (
        <video className="nd-pv-video" src={src} controls autoPlay playsInline />
      ) : (
        <Fallback />
      );
    }
    if (kind === "audio") {
      return src ? (
        <audio className="nd-pv-audio" src={src} controls autoPlay preload="metadata" />
      ) : (
        <Fallback />
      );
    }
    if (kind === "pdf" || kind === "html") {
      if (!src) return <Fallback />;
      return (
        <iframe
          className="nd-pv-frame"
          title={item.name}
          src={src}
          /* html 不给 same-origin：脚本照跑，但拿不到宿主窗口。pdf 只是渲染，同样够用。 */
          sandbox="allow-scripts allow-popups allow-forms allow-modals"
        />
      );
    }
    if (failed) return <p className="nd-pv-note">{t("artifacts.preview.unavailable")}</p>;
    if (text === null) return <p className="nd-pv-note">{t("artifacts.preview.loading")}</p>;
    if (text.binary) return <p className="nd-pv-note">{t("artifacts.preview.binary")}</p>;
    if (kind === "markdown") {
      return (
        <div className={`nd-pv-doc-layout${showToc && tocItems.length > 0 ? " has-toc" : ""}`}>
          {showToc && tocItems.length > 0 ? (
            <aside className="nd-pv-toc" aria-label="目录导航">
              <div className="nd-pv-toc-title">目录导航</div>
              <nav className="nd-pv-toc-list">
                {tocItems.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    className={`nd-pv-toc-item level-${h.level}${activeTocId === h.id ? " is-active" : ""}`}
                    title={h.text}
                    onClick={() => jumpToHeading(h.id)}
                  >
                    {h.text}
                  </button>
                ))}
              </nav>
            </aside>
          ) : null}
          <div className="nd-pv-doc-scroll">
            <div ref={docRef} className="nd-pv-doc">
              <Markdown text={text.content} onOpenFile={onOpenFile} />
            </div>
          </div>
        </div>
      );
    }
    /* 剩下的都按纯文本铺开（含认不出的扩展名）：能读出文本就没必要说「不能预览」。 */
    return (
      <>
        <pre className="nd-pv-code">{text.content}</pre>
        {text.truncated ? <p className="nd-pv-note">{t("artifacts.preview.truncated")}</p> : null}
      </>
    );
  })();

  return (
    <div
      className={`nd-pv-scrim${maximized ? " is-max" : ""}`}
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={cardRef}
        className={`nd-pv${maximized ? " is-max" : ""}`}
        style={maximized || size === null ? undefined : { width: size.w, height: size.h }}
        role="dialog"
        aria-modal="true"
        aria-label={item.name}
      >
        <header className="nd-pv-head">
          <span className="nd-pv-badge">{item.badge}</span>
          <span className="nd-pv-title" title={item.path}>
            {item.name}
          </span>
          <span className="nd-pv-path" title={item.path}>
            {item.path}
          </span>
          <div className="nd-pv-acts">
            {kind === "markdown" && tocItems.length > 0 ? (
              <button
                type="button"
                className={`nd-pv-icon${showToc ? " is-active" : ""}`}
                aria-label="目录导航"
                title={showToc ? "收起目录" : "展开目录"}
                onClick={() => setTocPref(!showToc)}
              >
                <svg viewBox="0 0 24 24" aria-hidden>
                  <path
                    d="M4 6h16M4 12h12M4 18h8"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            ) : null}
            {kind === "image" && view.z > MIN_ZOOM + 0.001 ? (
              <button
                type="button"
                className="nd-pv-zoom"
                title={t("artifacts.preview.zoomReset")}
                onClick={() => setView(RESET_VIEW)}
              >
                {Math.round(view.z * 100)}%
              </button>
            ) : null}
            <button
              type="button"
              className="nd-pv-icon"
              aria-label={t(maximized ? "artifacts.preview.restore" : "artifacts.preview.fullscreen")}
              title={t(maximized ? "artifacts.preview.restore" : "artifacts.preview.fullscreen")}
              onClick={() => setMaximized((was) => !was)}
            >
              <svg viewBox="0 0 24 24" aria-hidden>
                {maximized ? (
                  <path
                    d="M4 9h5V4M20 9h-5V4M20 15h-5v5M4 15h5v5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                ) : (
                  <path
                    d="M9 4H4v5M15 4h5v5M15 20h5v-5M9 20H4v-5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                )}
              </svg>
            </button>
            <button
              type="button"
              className="nd-pv-icon"
              aria-label={t("artifacts.preview.shrink")}
              title={t("artifacts.preview.shrink")}
              onClick={shrink}
            >
              <svg viewBox="0 0 24 24" aria-hidden>
                <path
                  d="M9 3v6H3M15 21v-6h6M21 9h-6V3M3 15h6v6"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
            <button type="button" className="nd-pv-x" aria-label={t("artifacts.preview.close")} onClick={onClose}>
              ×
            </button>
          </div>
        </header>
        <div className={`nd-pv-body${kind === "image" && src ? " has-stage" : ""}`}>{body}</div>
        {/* 缩放握把：自绘而不是 CSS `resize`——正文是可滚动区，用原生会把拖拽抢走。 */}
        {maximized ? null : (
          <div
            className="nd-pv-grip"
            aria-hidden
            onPointerDown={onGripDown}
            onPointerMove={onGripMove}
            onPointerUp={onGripUp}
            onPointerCancel={onGripUp}
          />
        )}
      </div>
    </div>
  );
}

function Fallback() {
  const t = useT();
  return <p className="nd-pv-note">{t("artifacts.preview.unavailable")}</p>;
}
