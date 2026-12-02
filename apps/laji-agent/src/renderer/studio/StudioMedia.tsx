// 创造模式的素材预览：缩略图 + 放大浮层。
//
// 节点里只存工作区相对路径，地址由 studioMediaUrl 现拼（laji-media://），
// 所以大图和视频既不用经 IPC 搬数据，也不受 data URL 的体积上限。

import { useEffect } from "react";
import { createPortal } from "react-dom";

import { mediaKindOfRel, studioMediaUrl } from "../../shared/studio-media-path";

/** 参考素材的小缩略图：图片给图，视频/音频给类型角标。 */
export function RefThumb(props: { rel: string }) {
  const kind = mediaKindOfRel(props.rel);
  const src = studioMediaUrl(props.rel);
  if (kind === "image") return <img src={src} alt="" loading="lazy" />;
  if (kind === "video") {
    return (
      <>
        <video src={src} muted preload="metadata" />
        <i className="st-ref-kind">视频</i>
      </>
    );
  }
  return <i className="st-ref-kind">{kind === "audio" ? "音频" : "文件"}</i>;
}

/**
 * 悬停预览：鼠标停在缩略图上就出这一层，不用先点开大图。
 * 视频直接静音循环播，音频只给类型标签（这层不吃指针事件，否则悬停会自己闪烁）。
 */
export function MediaPeek(props: { rel: string }) {
  const kind = mediaKindOfRel(props.rel);
  const src = studioMediaUrl(props.rel);
  if (kind === "image") return <img src={src} alt="" />;
  if (kind === "video") return <video src={src} muted autoPlay loop playsInline />;
  return (
    <span className="st-peek-fallback">
      <i className="st-ref-kind">{kind === "audio" ? "音频" : kind === "text" ? "文本" : "文件"}</i>
      <span>点击看大图</span>
    </span>
  );
}

/** 放大预览：图片看大图，视频/音频直接播；Esc 或点背景关闭。 */
export function MediaLightbox(props: { rel: string; onClose: () => void }) {
  const { rel, onClose } = props;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const kind = mediaKindOfRel(rel);
  const src = studioMediaUrl(rel);
  const name = rel.split("/").pop() ?? rel;
  return createPortal(
    <div className="st-lightbox" role="dialog" aria-label={name} onPointerDown={onClose}>
      <div className="st-lightbox-box" onPointerDown={(e) => e.stopPropagation()}>
        {kind === "image" ? <img src={src} alt={name} /> : null}
        {kind === "video" ? <video src={src} controls autoPlay /> : null}
        {kind === "audio" ? <audio src={src} controls autoPlay /> : null}
        {kind === "text" ? <p className="st-lightbox-none">这个文件没法预览</p> : null}
        <footer className="st-lightbox-foot">
          <span className="st-lightbox-name">{name}</span>
          <button type="button" className="st-lightbox-x" onClick={onClose} title="关闭">
            ×
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
