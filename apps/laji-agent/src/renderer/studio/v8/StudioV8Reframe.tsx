/**
 * 局部重拍弹层：在成片某一帧上涂蒙版 + 写一句要改什么。
 *
 * 这一层只管「改好一张首帧」，真正重跑这一镜交给上层（拿回来当参考图重新生成）。
 * 蒙版另画在一张覆盖视频的 canvas 上，导出前先铺黑底——主进程用 ffmpeg 取亮度，
 * 白=重画、黑=保留原像素，透明区不能是「什么都没有」，否则灰得没法判断。
 */

import { useEffect, useRef, useState } from "react";
import { studioMediaUrl } from "../../../shared/studio-media-path";
import { reframeStudioShot } from "../../studio-bridge";

export function V8ReframeModal(props: {
  /** 哪一镜：只用于产物命名和回报日志。 */
  shotId: string;
  shotNo: number;
  /** 这一镜的成片，抽帧就从它来。 */
  videoRel: string;
  /** 帧改好了：拿它当首帧重跑本镜。 */
  onRerun: (frameRel: string) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawing = useRef(false);
  const last = useRef<{ x: number; y: number } | null>(null);

  const [brush, setBrush] = useState(28);
  const [erase, setErase] = useState(false);
  const [painted, setPainted] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [atSec, setAtSec] = useState(0);
  /** 改好后停在这儿让用户看一眼，确认了才去重跑整镜。 */
  const [result, setResult] = useState<{ frameRel: string; composedRel: string } | null>(null);

  /** 视频尺寸定下来才能让蒙版和成片同分辨率，否则合成时得缩放、边缘会糊。 */
  const syncCanvas = () => {
    const v = videoRef.current;
    const c = canvasRef.current;
    if (v === null || c === null || v.videoWidth === 0) return;
    if (c.width === v.videoWidth && c.height === v.videoHeight) return;
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    setPainted(false);
  };

  useEffect(() => {
    syncCanvas();
  }, []);

  /** 屏幕坐标 → 蒙版像素坐标（蒙版按成片原分辨率存）。 */
  const pointOf = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = e.currentTarget;
    const rect = c.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * c.width,
      y: ((e.clientY - rect.top) / rect.height) * c.height,
    };
  };

  const stroke = (from: { x: number; y: number } | null, to: { x: number; y: number }) => {
    const c = canvasRef.current;
    const ctx = c?.getContext("2d");
    if (c === null || ctx === null || ctx === undefined) return;
    ctx.globalCompositeOperation = erase ? "destination-out" : "source-over";
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = (brush / 100) * c.width;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo((from ?? to).x, (from ?? to).y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    setPainted(true);
  };

  /** 导出蒙版：透明笔画先铺到黑底上，白=改、黑=留。 */
  const maskDataUrl = (): string | undefined => {
    const c = canvasRef.current;
    if (c === null || !painted) return undefined;
    const out = document.createElement("canvas");
    out.width = c.width;
    out.height = c.height;
    const ctx = out.getContext("2d");
    if (ctx === null) return undefined;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(c, 0, 0);
    return out.toDataURL("image/png");
  };

  const rerun = async () => {
    const text = instruction.trim();
    if (text === "") {
      setError("先写一句这一帧要改什么，比如「把背景换成雨夜」");
      return;
    }
    setBusy(true);
    setError(null);
    const out = await reframeStudioShot({
      shotId: props.shotId,
      videoRel: props.videoRel,
      atSec,
      instruction: text,
      ...(maskDataUrl() === undefined ? {} : { maskDataUrl: maskDataUrl() }),
    });
    setBusy(false);
    if (!out.ok || out.composedRel === undefined) {
      setError(out.error ?? "改帧没成功");
      return;
    }
    setResult({ frameRel: out.frameRel ?? "", composedRel: out.composedRel });
  };

  return (
    <div className="v8-st-modal is-open">
      <div className="v8-stm-veil" onClick={props.onClose} />
      <div className="v8-stm-sheet v8-rf" style={{ width: 720 }}>
        <div className="v8-stm-head">
          <h3>局部重拍 · 镜 {String(props.shotNo).padStart(2, "0")}</h3>
          <span>涂哪儿改哪儿，其余像素保持原样</span>
          <button type="button" className="v8-stm-x" onClick={props.onClose} aria-label="关闭">
            ×
          </button>
        </div>

        <div className="v8-stm-body">
          {result === null ? (
            <>
              <div className="v8-rf-stage">
                <video
                  ref={videoRef}
                  className="v8-rf-video"
                  src={studioMediaUrl(props.videoRel)}
                  preload="auto"
                  muted
                  playsInline
                  onLoadedMetadata={(e) => {
                    syncCanvas();
                    setAtSec(0);
                    e.currentTarget.currentTime = 0;
                  }}
                  onSeeked={(e) => setAtSec(Number(e.currentTarget.currentTime.toFixed(2)))}
                />
                <canvas
                  ref={canvasRef}
                  className="v8-rf-mask"
                  style={{ cursor: "crosshair" }}
                  onPointerDown={(e) => {
                    drawing.current = true;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    const p = pointOf(e);
                    last.current = p;
                    stroke(p, p);
                  }}
                  onPointerMove={(e) => {
                    if (!drawing.current) return;
                    const p = pointOf(e);
                    stroke(last.current, p);
                    last.current = p;
                  }}
                  onPointerUp={() => {
                    drawing.current = false;
                    last.current = null;
                  }}
                  onPointerLeave={() => {
                    drawing.current = false;
                    last.current = null;
                  }}
                />
              </div>

              <div className="v8-rf-bar">
                <label className="v8-rf-time">
                  <span>取这一帧</span>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(0.1, Number(videoRef.current?.duration ?? 0) || 0.1)}
                    step={0.05}
                    value={atSec}
                    onChange={(e) => {
                      const t = Number(e.target.value);
                      setAtSec(t);
                      if (videoRef.current !== null) videoRef.current.currentTime = t;
                    }}
                  />
                  <b>{atSec.toFixed(2)}s</b>
                </label>
                <label className="v8-rf-size">
                  <span>笔刷</span>
                  <input
                    type="range"
                    min={6}
                    max={90}
                    step={1}
                    value={brush}
                    onChange={(e) => setBrush(Number(e.target.value))}
                  />
                </label>
                <button
                  type="button"
                  className={erase ? "v8-ghost-btn is-on" : "v8-ghost-btn"}
                  onClick={() => setErase((v) => !v)}
                >
                  橡皮
                </button>
                <button
                  type="button"
                  className="v8-ghost-btn"
                  disabled={!painted}
                  onClick={() => {
                    const c = canvasRef.current;
                    const ctx = c?.getContext("2d");
                    if (c !== null && ctx !== null && ctx !== undefined) {
                      ctx.clearRect(0, 0, c.width, c.height);
                    }
                    setPainted(false);
                  }}
                >
                  清空蒙版
                </button>
                <span className="v8-tip">{painted ? "只改选中的区域" : "没涂 = 整帧重画"}</span>
              </div>

              <textarea
                className="v8-rf-prompt"
                rows={3}
                placeholder="这一帧要改成什么样？例如：把桌上的水杯换成空杯，人物和姿势不变"
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
              />
              {error === null ? null : <p className="v8-rf-err">{error}</p>}
            </>
          ) : (
            <div className="v8-rf-done">
              <img className="v8-rf-shot" src={studioMediaUrl(result.composedRel)} alt="改好的首帧" />
              <div className="v8-rf-done-side">
                <h4>这一帧已经改好</h4>
                <p>
                  现在拿它当首帧重跑本镜。新成片会作为这一镜的新版本追加，原来的不会被盖掉；动作和运镜会重新生成，
                  未必和原片逐帧对上。
                </p>
                <button
                  type="button"
                  className="v8-ghost-btn"
                  onClick={() => {
                    setResult(null);
                    setError(null);
                  }}
                >
                  再改一次
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="v8-stm-foot">
          <span className="v8-tip">{busy ? "正在改这一帧，出图要十几秒…" : ""}</span>
          <button type="button" className="v8-ghost-btn" onClick={props.onClose}>
            取消
          </button>
          {result === null ? (
            <button type="button" className="v8-primary-btn" disabled={busy} onClick={() => void rerun()}>
              {busy ? "改帧中…" : "改这一帧"}
            </button>
          ) : (
            <button type="button" className="v8-primary-btn" onClick={() => props.onRerun(result.composedRel)}>
              按这帧重拍
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
