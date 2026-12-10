// 创造模式的素材预览：缩略图 + 放大浮层。
//
// 节点里只存工作区相对路径，地址由 studioMediaUrl 现拼（laji-media://），
// 所以大图和视频既不用经 IPC 搬数据，也不受 data URL 的体积上限。

import { useEffect } from "react";
import { createPortal } from "react-dom";

import { mediaKindOfRel, studioMediaUrl } from "../../shared/studio-media-path";

/**
 * 视频缩略图：只拉元数据，再 seek 到 0.04s 逼出首帧。
 *
 * Chromium 对 `preload="metadata"` 的 video 不会自己画帧，不 seek 就是一块黑；
 * 悬停浮层能出画面是因为那层是 autoPlay，别拿它当“资源没问题”的依据。
 */
export function VideoThumb(props: { src: string; className?: string }) {
  return (
    <video
      className={props.className}
      src={props.src}
      muted
      preload="metadata"
      playsInline
      onLoadedMetadata={(e) => {
        const el = e.currentTarget;
        if (el.currentTime === 0 && el.duration > 0) el.currentTime = 0.04;
      }}
    />
  );
}

/** 参考素材的小缩略图：图片给图，视频/音频给类型角标。 */
export function RefThumb(props: { rel: string }) {
  const kind = mediaKindOfRel(props.rel);
  const src = studioMediaUrl(props.rel);
  if (kind === "image") return <img src={src} alt="" loading="lazy" />;
  if (kind === "video") {
    return (
      <>
        <VideoThumb src={src} />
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

/**
 * 成品预览：出图就回 `<img>`，出片就回 `<video>`。
 *
 * 产物到底是哪种只看扩展名 —— 卡片和幕布都靠它，不用每处再判一次。
 * 出片不自动播：刚跑完就自己响/自己动，抢的是正在写下一句的人。
 */
export function ResultPreview(props: { rel: string; className?: string; bare?: boolean }) {
  const src = studioMediaUrl(props.rel);
  if (mediaKindOfRel(props.rel) === "image") {
    return <img className={props.className} src={src} alt="" />;
  }
  /* bare：对比层叠放用，不弹控件、静音自播，两版才看得成同一条时间轴。 */
  if (props.bare === true) {
    return (
      <video
        className={props.className}
        src={src}
        muted
        autoPlay
        loop
        playsInline
        preload="auto"
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          if (el.currentTime === 0) el.currentTime = 0.04;
        }}
      />
    );
  }
  return (
    <video
      className={props.className}
      src={src}
      controls
      preload="metadata"
      playsInline
      onLoadedMetadata={(e) => {
        /* 首帧当封面：不播也得看得出是哪一镜，不然是一块黑。 */
        const el = e.currentTarget;
        if (el.currentTime === 0) el.currentTime = 0.04;
      }}
    />
  );
}

/**
 * 放大预览：图片看大图，视频/音频直接播；Esc 或点背景关闭。
 *
 * 带 `dubRel` 时画面静音、换成这条配音：镜片自带的音轨是模型音画同出的副产物，
 * 留着它只会盖住台词。
 */
export function MediaLightbox(props: { rel: string; onClose: () => void; dubRel?: string }) {
  const { rel, onClose } = props;
  const dubRel = props.dubRel === undefined || props.dubRel === "" ? undefined : props.dubRel;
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
        {kind === "video" ? <video src={src} controls autoPlay muted={dubRel !== undefined} /> : null}
        {kind === "audio" ? <audio src={src} controls autoPlay /> : null}
        {kind === "text" ? <p className="st-lightbox-none">这个文件没法预览</p> : null}
        {dubRel === undefined ? null : <audio src={studioMediaUrl(dubRel)} controls autoPlay style={{ width: "100%" }} />}
        <footer className="st-lightbox-foot">
          <span className="st-lightbox-name">
            {name}
            {dubRel === undefined ? "" : "（画面已静音，声音走下方合成配音）"}
          </span>
          <button type="button" className="st-lightbox-x" onClick={onClose} title="关闭">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
