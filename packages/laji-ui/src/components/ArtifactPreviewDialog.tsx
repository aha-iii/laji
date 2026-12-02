import { useEffect, useMemo, useState } from "react";

import { useT } from "../i18n";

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
  py: "text",
  rs: "text",
  go: "text",
  java: "text",
  sql: "text",
  ini: "text",
  conf: "text",
  env: "text",
};

/** 名字里没有扩展名时（`Makefile`、`Dockerfile`）也当文本看。 */
const TEXT_NAMES = new Set(["makefile", "dockerfile", "readme", "license", "procfile"]);

export function previewKindOf(name: string): PreviewKind {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return TEXT_NAMES.has(name.toLowerCase()) ? "text" : "other";
  return BY_EXT[name.slice(dot + 1).toLowerCase()] ?? "other";
}

function needsText(kind: PreviewKind): boolean {
  return kind === "markdown" || kind === "text";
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
 * 其余文本按源码显示；真的要看懂再走「在编辑器中打开」。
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
      return src ? <img className="nd-pv-image" src={src} alt={item.name} /> : <Fallback />;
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
        <div className="nd-pv-doc">
          <Markdown text={text.content} />
        </div>
      );
    }
    if (kind === "text") {
      return (
        <>
          <pre className="nd-pv-code">{text.content}</pre>
          {text.truncated ? <p className="nd-pv-note">{t("artifacts.preview.truncated")}</p> : null}
        </>
      );
    }
    return <p className="nd-pv-note">{t("artifacts.preview.unavailable")}</p>;
  })();

  return (
    <div
      className="nd-pv-scrim"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="nd-pv" role="dialog" aria-modal="true" aria-label={item.name}>
        <header className="nd-pv-head">
          <span className="nd-pv-badge">{item.badge}</span>
          <span className="nd-pv-title" title={item.path}>
            {item.name}
          </span>
          <span className="nd-pv-path" title={item.path}>
            {item.path}
          </span>
          <div className="nd-pv-acts">
            {onOpenInBrowser && (kind === "pdf" || kind === "html") ? (
              <button type="button" onClick={() => onOpenInBrowser(item.path)}>
                {t("artifacts.openInBrowser")}
              </button>
            ) : null}
            {onOpenFile ? (
              <button type="button" onClick={() => onOpenFile(item.path)}>
                {t("artifacts.preview.inEditor")}
              </button>
            ) : null}
            {onRevealPath ? (
              <button type="button" onClick={() => onRevealPath(item.path)}>
                {t("artifacts.reveal")}
              </button>
            ) : null}
            <button type="button" className="nd-pv-x" aria-label={t("artifacts.preview.close")} onClick={onClose}>
              ×
            </button>
          </div>
        </header>
        <div className="nd-pv-body">{body}</div>
      </div>
    </div>
  );
}

function Fallback() {
  const t = useT();
  return <p className="nd-pv-note">{t("artifacts.preview.unavailable")}</p>;
}
