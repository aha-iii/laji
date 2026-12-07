import { useState } from "react";
import { studioMediaUrl } from "../../../shared/studio-media-path";
import { VIDEO_MODELS, capsNote } from "../StudioSubViews";

/**
 * 首页这排生成设置：模型、参考模式、单镜时长。
 *
 * 值不在这里另存一份——点完就交给父级写进工作台参数，出片那一步用的还是同一份。
 */
export type V8Gen = {
  model: string;
  refMode: string;
  duration: number;
};

/**
 * 单镜时长：和 `studio-generate` 接受的范围对齐。
 *
 * 30 秒能选是因为主进程会自己拆段续拍（一段封顶 15 秒、6 段封顶 ≈ 90 秒），
 * 超了就报错叫人拆镜头，不会默默出一段短的。
 */
export const V8_DURATIONS: readonly number[] = [5, 10, 15, 30];
/** 参考模式：主进程认「首帧/尾帧」进 frame_images，其余当参考图。 */
export const V8_REF_MODES: readonly string[] = ["全能参考", "首帧", "尾帧", "风格参考"];

export type V8GenRef = { rel: string; name: string; kind: string };

export function V8GenBar(props: {
  gen: V8Gen;
  onChange: (patch: Partial<V8Gen>) => void;
  refs: readonly V8GenRef[];
  onPickRefs: () => void;
  onRemoveRef: (rel: string) => void;
}) {
  const [open, setOpen] = useState<"model" | "ref" | "dur" | null>(null);
  const model = VIDEO_MODELS.find((m) => m.id === props.gen.model);
  const flip = (key: "model" | "ref" | "dur") => setOpen(open === key ? null : key);

  return (
    <div className="v8-gen">
      <div className="v8-gen-row">
        <div className="v8-gen-cell">
          <button type="button" className="v8-gen-btn" onClick={() => flip("model")}>
            <span className="v8-gen-k">模型</span>
            {model?.label ?? props.gen.model}
            <i className="v8-gen-caret">▾</i>
          </button>
          {open === "model" ? (
            <div className="v8-gen-pop">
              <div className="v8-ph">视频模型</div>
              {VIDEO_MODELS.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={`v8-gen-opt${props.gen.model === m.id ? " is-on" : ""}`}
                  onClick={() => {
                    props.onChange({ model: m.id });
                    setOpen(null);
                  }}
                >
                  <b>{m.label}</b>
                  <i>
                    {m.sub}
                    {capsNote(m.id) === "" ? "" : ` · ${capsNote(m.id)}`}
                  </i>
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <div className="v8-gen-cell">
          <button type="button" className="v8-gen-btn" onClick={() => flip("ref")}>
            <span className="v8-gen-k">参考</span>
            {props.gen.refMode}
            <i className="v8-gen-caret">▾</i>
          </button>
          {open === "ref" ? (
            <div className="v8-gen-pop">
              <div className="v8-ph">参考怎么用</div>
              {V8_REF_MODES.map((m) => (
                <button
                  key={m}
                  type="button"
                  className={`v8-gen-opt${props.gen.refMode === m ? " is-on" : ""}`}
                  onClick={() => {
                    props.onChange({ refMode: m });
                    setOpen(null);
                  }}
                >
                  <b>{m}</b>
                  <i>
                    {m === "首帧" || m === "尾帧"
                      ? "第一张当片头/片尾，其余忽略"
                      : m === "风格参考"
                        ? "只借色调与质感，不改人设"
                        : "几张一起喂，保持人和景一致"}
                  </i>
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <div className="v8-gen-cell">
          <button type="button" className="v8-gen-btn" onClick={() => flip("dur")}>
            <span className="v8-gen-k">单镜</span>
            {props.gen.duration}s
            <i className="v8-gen-caret">▾</i>
          </button>
          {open === "dur" ? (
            <div className="v8-gen-pop">
              <div className="v8-ph">每个镜头多长</div>
              {V8_DURATIONS.map((d) => (
                <button
                  key={d}
                  type="button"
                  className={`v8-gen-opt${props.gen.duration === d ? " is-on" : ""}`}
                  onClick={() => {
                    props.onChange({ duration: d });
                    setOpen(null);
                  }}
                >
                  <b>{d} 秒</b>
                  <i>{d <= 5 ? "快，适合对话与反应" : d <= 10 ? "稳，适合推进" : "长，适合空镜与调度"}</i>
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <button
          type="button"
          className="v8-gen-add"
          onClick={() => {
            props.onPickRefs();
            setOpen(null);
          }}
        >
          ＋ 参考素材
        </button>
      </div>

      {props.refs.length > 0 ? (
        <div className="v8-gen-refs">
          {props.refs.map((r) => (
            <button
              key={r.rel}
              type="button"
              className="v8-gen-ref"
              title={`${r.name} · 点一下就不再带上`}
              onClick={() => props.onRemoveRef(r.rel)}
            >
              {r.kind === "image" ? <img src={studioMediaUrl(r.rel)} alt="" /> : <span className="v8-gen-vf" />}
              <em>×</em>
            </button>
          ))}
          <span className="v8-gen-hint">{props.refs.length} 个参考 · 出片时按「{props.gen.refMode}」用</span>
        </div>
      ) : null}
    </div>
  );
}
