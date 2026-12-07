/**
 * 拆镜预览：点「拆成分镜」先看拆成什么样，再决定要不要落表。
 *
 * 规则拆镜有自己的脾气（一句一镜、台词按字数估时长），不先给一眼就落表，
 * 用户只能看见一堆不认识的镜头。这里把每镜的画面、场次、台词、时长摊开，
 * 勾掉不要的，确认才写进分镜表。
 */

import { useMemo, useState } from "react";
import type { ShotSeed } from "./scriptOps";
import { shotSec } from "../format";

type Props = {
  seeds: readonly ShotSeed[];
  onClose: () => void;
  onApply: (picked: readonly ShotSeed[]) => void;
};

function secText(total: number): string {
  if (total < 60) return `${total} 秒`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s === 0 ? `${m} 分` : `${m} 分 ${s} 秒`;
}

/** brief 里带着「场 1 外景·街道·夜 · 」前缀，预览里场次单独成行，这里去掉重复。 */
function bodyOf(seed: ShotSeed): string {
  const scene = seed.scene ?? "";
  if (scene !== "" && seed.brief.startsWith(`${scene} · `)) return seed.brief.slice(scene.length + 3);
  return seed.brief;
}

export function V8SplitPreview(props: Props) {
  const [dropped, setDropped] = useState<ReadonlySet<number>>(new Set());

  const rows = useMemo(() => {
    let lastScene: string | undefined;
    return props.seeds.map((seed, i) => {
      const head = seed.scene !== undefined && seed.scene !== lastScene ? seed.scene : null;
      lastScene = seed.scene;
      return { seed, i, head };
    });
  }, [props.seeds]);

  const picked = props.seeds.filter((_, i) => !dropped.has(i));
  const totalSec = picked.reduce((n, s) => n + s.dur, 0);

  const toggle = (i: number) => {
    const next = new Set(dropped);
    if (next.has(i)) next.delete(i);
    else next.add(i);
    setDropped(next);
  };

  return (
    <div className="v8-st-modal v8-sp-modal is-open">
      <div className="v8-stm-veil" onClick={props.onClose} />
      <div className="v8-stm-sheet v8-sp-sheet">
        <div className="v8-stm-head">
          <h3>拆镜预览</h3>
          <span>
            {props.seeds.length} 镜 · {secText(props.seeds.reduce((n, s) => n + s.dur, 0))}
          </span>
          <button type="button" className="v8-stm-x" onClick={props.onClose} aria-label="关闭">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </div>

        <div className="v8-sp-tools">
          <span>按剧本正文拆的草稿，勾掉的不会进分镜表</span>
          <button
            type="button"
            className="v8-ghost-btn v8-ghost-btn--sm"
            onClick={() => setDropped(dropped.size === props.seeds.length ? new Set() : new Set(props.seeds.map((_, i) => i)))}
          >
            {dropped.size === props.seeds.length ? "全选" : "全不选"}
          </button>
        </div>

        <div className="v8-stm-body v8-sp-body">
          {rows.map(({ seed, i, head }) => (
            <div key={`sp${i}`} className="v8-sp-item">
              {head === null ? null : <div className="v8-sp-scene">{head}</div>}
              <button
                type="button"
                className={`v8-sp-row${dropped.has(i) ? " is-off" : ""}`}
                onClick={() => toggle(i)}
                aria-pressed={!dropped.has(i)}
              >
                <span className="v8-sp-tick" aria-hidden="true">
                  {dropped.has(i) ? "" : "✓"}
                </span>
                <em className="v8-sp-no">#{String(i + 1).padStart(2, "0")}</em>
                <em className="v8-sp-dur">{shotSec(seed.dur)}s</em>
                <span className="v8-sp-txt">
                  <span className="v8-sp-brief">{bodyOf(seed)}</span>
                  {seed.line === undefined ? null : (
                    <span className="v8-sp-line">
                      {seed.who === undefined ? "" : `${seed.who}：`}「{seed.line}」
                    </span>
                  )}
                </span>
              </button>
            </div>
          ))}
        </div>

        <div className="v8-stm-foot">
          <span className="v8-tip">
            已选 {picked.length} 镜 · {secText(totalSec)}
          </span>
          <button type="button" className="v8-ghost-btn" onClick={props.onClose}>
            取消
          </button>
          <button
            type="button"
            className="v8-primary-btn"
            disabled={picked.length === 0}
            onClick={() => props.onApply(picked)}
          >
            拆成 {picked.length} 镜
          </button>
        </div>
      </div>
    </div>
  );
}
