/**
 * 工作台顶部三个 spec-chip 的弹层（题材 / 风格 / 画布）。
 * DOM 与 class 照原型 index.html 3595–3637 的 st-modal / stm-* 结构。
 */

import { useState } from "react";
import { studioMediaUrl } from "../../../shared/studio-media-path";
import { plainDesc } from "./plainText";
import {
  V8_FPS,
  V8_GENRES,
  V8_GENRE_TABS,
  V8_RATIOS,
  V8_RESOLUTIONS,
  V8_STYLES,
  V8_STYLE_TABS,
  type V8GenreCat,
  type V8StyleCat,
} from "./studioV8HomeData";

export type V8SpecModalKey = "genre" | "style" | "canvas" | "cast";

type BaseProps = {
  onClose: () => void;
};

function CloseIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

function Frame(props: {
  title: string;
  /** 副标题：只给需要解释「这一步在干什么」的弹层，不传就不占位。 */
  hint?: string;
  width?: number;
  tip?: string;
  okText: string;
  onClose: () => void;
  onOk: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="v8-st-modal is-open">
      <div className="v8-stm-veil" onClick={props.onClose} />
      <div className="v8-stm-sheet" style={props.width === undefined ? undefined : { width: props.width }}>
        <div className="v8-stm-head">
          <h3>{props.title}</h3>
          {props.hint === undefined || props.hint === "" ? null : <span>{props.hint}</span>}
          <button type="button" className="v8-stm-x" onClick={props.onClose} aria-label="关闭">
            <CloseIcon />
          </button>
        </div>
        <div className="v8-stm-body">{props.children}</div>
        <div className="v8-stm-foot">
          <span className="v8-tip">{props.tip ?? ""}</span>
          <button type="button" className="v8-ghost-btn" onClick={props.onClose}>
            取消
          </button>
          <button type="button" className="v8-primary-btn" onClick={props.onOk}>
            {props.okText}
          </button>
        </div>
      </div>
    </div>
  );
}

export function V8ConfirmModal(props: {
  title: string;
  body: string;
  okText?: string;
  danger?: boolean;
  onCancel: () => void;
  onOk: () => void;
}) {
  return (
    <div className="v8-st-modal v8-sp-modal is-open">
      <div className="v8-stm-veil" onClick={props.onCancel} />
      <div className="v8-stm-sheet v8-cfm" style={{ width: 372 }}>
        <div className="v8-stm-head">
          <h3>{props.title}</h3>
        </div>
        <div className="v8-stm-body">
          <p className="v8-cfm-p">{props.body}</p>
        </div>
        <div className="v8-stm-foot">
          <span className="v8-tip" />
          <button type="button" className="v8-ghost-btn" onClick={props.onCancel}>
            取消
          </button>
          <button
            type="button"
            className={props.danger === true ? "v8-primary-btn is-danger" : "v8-primary-btn"}
            onClick={props.onOk}
          >
            {props.okText ?? "确认"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function V8GenreModal(props: BaseProps & { value: string; onPick: (name: string) => void }) {
  const [tab, setTab] = useState<V8GenreCat | "all">("all");
  const [sel, setSel] = useState<string>(props.value);
  const list = V8_GENRES.filter((g) => tab === "all" || g.cat === tab);

  return (
    <Frame
      title="题材"
      hint="一次选一个，换题材不会重算剧本"
      tip={`已选 ${sel === "" ? 0 : 1} 个 · 目前只记在项目上，不进生成提示词`}
      okText="用这个题材"
      onClose={props.onClose}
      onOk={() => {
        props.onPick(sel);
        props.onClose();
      }}
    >
      <div className="v8-stm-tabs">
        {V8_GENRE_TABS.map((t) => (
          <button
            type="button"
            key={t.key}
            className={tab === t.key ? "is-on" : ""}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="v8-stm-grid g">
        {list.map((g) => (
          <button
            type="button"
            key={g.name}
            className={`v8-g-tag${sel === g.name ? " is-sel" : ""}`}
            onClick={() => setSel(g.name)}
          >
            {g.name}
          </button>
        ))}
      </div>
    </Frame>
  );
}

export function V8StyleModal(props: BaseProps & { value: string; onPick: (name: string) => void }) {
  const [tab, setTab] = useState<V8StyleCat | "official">("official");
  const [sel, setSel] = useState<string>(props.value);
  const list = V8_STYLES.filter((s) => tab === "official" || s.cat === tab);

  return (
    <Frame
      title="风格"
      hint="锁定后，资产、分镜、出片共用同一套质感"
      tip="换风格不会重算剧本、不动已排的分镜"
      okText="用这个风格"
      onClose={props.onClose}
      onOk={() => {
        props.onPick(sel);
        props.onClose();
      }}
    >
      <div className="v8-stm-tabs">
        {V8_STYLE_TABS.map((t) => (
          <button
            type="button"
            key={t.key}
            className={tab === t.key ? "is-on" : ""}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="v8-stm-grid s">
        {list.map((s) => (
          <button
            type="button"
            key={s.name}
            className={`v8-sm-card${sel === s.name ? " is-sel" : ""}`}
            onClick={() => setSel(s.name)}
          >
            <span
              className="v8-sm-thumb"
              style={{
                backgroundImage: `url(${s.thumb})`,
                ...(s.filter === undefined ? {} : { filter: s.filter }),
              }}
            />
            <span className="v8-sm-name">{s.name}</span>
            <span className="v8-sm-desc">{s.desc}</span>
          </button>
        ))}
      </div>
    </Frame>
  );
}

export function V8CanvasModal(
  props: BaseProps & {
    ratio: string;
    resolution: string;
    fps: number;
    onPick: (v: { ratio: string; resolution: string; fps: number }) => void;
  },
) {
  const [ratio, setRatio] = useState(props.ratio);
  const [resolution, setResolution] = useState(props.resolution);
  const [fps, setFps] = useState(props.fps);

  return (
    <Frame
      title="画布"
      hint="出片比例、分辨率与帧率。H3 生成恒 24fps，选 48 由后处理补帧，后期按这个剪"
      width={620}
      tip="改画布会让已排的镜头重新构图，但不清空已出的片"
      okText="用这个画布"
      onClose={props.onClose}
      onOk={() => {
        props.onPick({ ratio, resolution, fps });
        props.onClose();
      }}
    >
      <div className="v8-stm-grid c">
        {V8_RATIOS.map((r) => (
          <button
            type="button"
            key={r.ratio}
            className={`v8-cv-card${ratio === r.ratio ? " is-sel" : ""}`}
            onClick={() => setRatio(r.ratio)}
          >
            <span className="v8-cv-box" style={{ width: r.w, height: r.h }} />
            <span className="v8-cv-name">{r.ratio}</span>
            <span className="v8-cv-sub">{r.sub}</span>
          </button>
        ))}
      </div>
      <div className="v8-stm-sub">分辨率</div>
      <div className="v8-stm-seg">
        {V8_RESOLUTIONS.map((r) => (
          <button
            type="button"
            key={r.key}
            className={resolution === r.key ? "is-on" : ""}
            onClick={() => setResolution(r.key)}
          >
            {r.key}
          </button>
        ))}
        <span className="v8-stm-seg-sep" />
        {V8_FPS.map((f) => (
          <button
            type="button"
            key={f.key}
            className={fps === f.key ? "is-on" : ""}
            onClick={() => setFps(f.key)}
          >
            {f.key} fps
          </button>
        ))}
      </div>
    </Frame>
  );
}

/** 一张角色卡：就是 03 资产屏里建的那一批，名字 + 人设 + 一张定妆图。 */
export type V8CastCard = { id: string; name: string; rel: string; desc: string };

/**
 * 本集角色选择。
 *
 * 左栏那个「+ 角色」以前直接跳到 03 资产屏——人已经在分镜里，跳走等于丢上下文。
 * 这里就地挑：勾上的几张脸跟着本集每一镜出片。
 */
export function V8CastModal(
  props: BaseProps & {
    rows: readonly V8CastCard[];
    picked: readonly string[];
    onPick: (ids: readonly string[]) => void;
    onGoAssets: () => void;
  },
) {
  const [sel, setSel] = useState<string[]>([...props.picked]);
  const toggle = (id: string): void => {
    setSel((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  return (
    <Frame
      title="本集角色"
      width={620}
      okText="就用这几位"
      onClose={props.onClose}
      onOk={() => {
        props.onPick(sel);
        props.onClose();
      }}
    >
      {props.rows.length === 0 ? (
        <div className="v8-cast-none">
          <b>还没有角色卡</b>
          <p>角色卡在 03 资产屏建：一个名字、一段人设、一张定妆图。建好回来这里挑。</p>
          <button type="button" className="v8-primary-btn" onClick={props.onGoAssets}>
            去 03 资产屏建卡
          </button>
        </div>
      ) : (
        <div className="v8-cast-pick">
          {props.rows.map((c) => {
            const on = sel.includes(c.id);
            return (
              <button
                type="button"
                key={c.id}
                className={`v8-cast-pick-card${on ? " is-sel" : ""}`}
                onClick={() => toggle(c.id)}
              >
                <span
                  className="v8-cast-pick-th"
                  style={
                    c.rel === "" ? undefined : { backgroundImage: `url(${studioMediaUrl(c.rel)})` }
                  }
                >
                  {c.rel === "" ? <i>{c.name.slice(0, 1)}</i> : null}
                  <em className="v8-cast-pick-tick" aria-hidden="true" />
                </span>
                <span className="v8-cast-pick-txt">
                  <b>{c.name}</b>
                  {c.desc.trim() === "" ? null : <i>{plainDesc(c.desc)}</i>}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </Frame>
  );
}
