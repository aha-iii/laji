import { useEffect, useRef } from "react";

const NS = "http://www.w3.org/2000/svg";

const ROWS = 5;
const TOP = 26;
const ROW_H = 19;
const PAD_X = 16;
const HEIGHT = 126;
const AMP = 2.2;
const LAM = 26;

const ROW_MS = 2400;
const LIFT_MS = 300;
const HOLD_MS = 1500;
const ROW_VAR = [1, 0.9, 1.12, 0.95, 1.06];
/** Per-row length and amplitude, so five lines read as a written page, not a printed pattern. */
const ROW_LEN = [1, 0.94, 0.99, 0.87, 1];
const ROW_AMP = [1, 0.88, 1.1, 0.92, 1.04];

const PEN_PATH = "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z";
const PEN_SCALE = 0.74;
const PEN_TIP_X = 3.6;
const PEN_TIP_Y = 20;

function svgEl(tag: string, attrs: Record<string, string | number>): SVGElement {
  const node = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

/** One horizontal sine stroke, sampled every 2px so the head stays smooth at any width. */
function wavePath(width: number, y: number, phase: number, ampScale: number, lenScale: number): string {
  const x0 = PAD_X;
  const span = Math.max(40, width - PAD_X * 2) * lenScale;
  const x1 = x0 + span;
  const points: string[] = [];
  for (let x = x0; x <= x1; x += 2) {
    const yy = y + AMP * ampScale * Math.sin(((x - x0) / LAM) * Math.PI * 2 + phase);
    points.push(`${x.toFixed(1)} ${yy.toFixed(1)}`);
  }
  return `M${points.join(" L")}`;
}

/**
 * Placeholder body for a Write tool call whose arguments are still streaming: a sheet of ruled
 * paper where a pencil draws the lines in waves. Nothing here claims to know the file content —
 * the arguments are empty at this stage, so the ink is rhythm, not data.
 */
export function WritePendingPaper() {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

    let frame = 0;
    let cycle = 1;
    let width = 0;
    let svg: SVGSVGElement | null = null;
    let pen: SVGGElement | null = null;
    let paths: SVGPathElement[] = [];
    let lens: number[] = [];
    let starts: number[] = [];
    let durs: number[] = [];

    const drawStatic = () => {
      for (const path of paths) {
        path.style.strokeDashoffset = "0";
        path.style.opacity = "0.46";
      }
      pen?.setAttribute("opacity", "0");
    };

    const build = (nextWidth: number) => {
      if (nextWidth < 40) return;
      if (!svg) {
        svg = document.createElementNS(NS, "svg");
        svg.setAttribute("height", String(HEIGHT));
        svg.setAttribute("aria-hidden", "true");
        host.appendChild(svg);
      }
      width = Math.round(nextWidth);
      svg.setAttribute("viewBox", `0 0 ${width} ${HEIGHT}`);
      while (svg.firstChild) svg.removeChild(svg.firstChild);

      paths = [];
      lens = [];
      starts = [];
      durs = [];
      let cursor = 0;
      for (let i = 0; i < ROWS; i += 1) {
        const y = TOP + i * ROW_H;
        svg.appendChild(
          svgEl("line", {
            x1: PAD_X - 6,
            y1: y + 5,
            x2: width - PAD_X + 2,
            y2: y + 5,
            class: "write-pending-guide",
          }),
        );
        const path = svgEl("path", {
          d: wavePath(width, y, i * 0.73, ROW_AMP[i % ROW_AMP.length], ROW_LEN[i % ROW_LEN.length]),
          class: "write-pending-ink",
          opacity: 0,
        }) as SVGPathElement;
        svg.appendChild(path);
        const len = path.getTotalLength();
        path.style.strokeDasharray = String(len);
        path.style.strokeDashoffset = String(len);
        const dur = ROW_MS * ROW_VAR[i % ROW_VAR.length];
        paths.push(path);
        lens.push(len);
        starts.push(cursor);
        durs.push(dur);
        cursor += dur + LIFT_MS;
      }

      cycle = cursor + HOLD_MS;
      pen = svgEl("g", { opacity: 0 }) as SVGGElement;
      pen.appendChild(svgEl("path", { d: PEN_PATH, class: "write-pending-pen" }));
      svg.appendChild(pen);

      if (reduced) drawStatic();
    };

    build(host.clientWidth);

    if (!reduced) {
      const origin = performance.now();
      const tick = (now: number) => {
        frame = requestAnimationFrame(tick);
        const t = (now - origin) % cycle;
        let active = -1;
        let local = 0;
        for (let i = 0; i < paths.length; i += 1) {
          if (t >= starts[i] && t < starts[i] + durs[i] + LIFT_MS) {
            active = i;
            local = t - starts[i];
            break;
          }
        }

        for (let i = 0; i < paths.length; i += 1) {
          const path = paths[i];
          if (active < 0 || i < active) {
            path.style.strokeDashoffset = "0";
            path.style.opacity = "0.4";
            continue;
          }
          if (i !== active) {
            path.style.strokeDashoffset = String(lens[i]);
            path.style.opacity = "0";
            continue;
          }

          const progress = Math.min(1, local / durs[i]);
          const eased = Math.max(0, Math.min(1, progress - 0.04 * Math.sin(progress * Math.PI * 2)));
          const cut = eased * lens[i];
          path.style.strokeDashoffset = String(lens[i] - cut);
          path.style.opacity = "1";

          const head = path.getPointAtLength(cut);
          const ahead = path.getPointAtLength(Math.min(lens[i], cut + 3));
          const angle = (Math.atan2(ahead.y - head.y, ahead.x - head.x) * 180) / Math.PI;
          const lifting = local > durs[i];
          const lift = lifting ? Math.sin(Math.PI * Math.min(1, (local - durs[i]) / LIFT_MS)) * 5 : 0;
          const opacity = lifting ? 1 - Math.min(1, (local - durs[i]) / LIFT_MS) : 1;
          pen?.setAttribute(
            "transform",
            `translate(${head.x.toFixed(2)},${(head.y - lift).toFixed(2)}) rotate(${(
              angle * 0.45
            ).toFixed(1)}) scale(${PEN_SCALE}) translate(${-PEN_TIP_X},${-PEN_TIP_Y})`,
          );
          pen?.setAttribute("opacity", String(opacity));
        }

        if (active < 0) pen?.setAttribute("opacity", "0");
      };
      frame = requestAnimationFrame(tick);
    }

    const observer = new ResizeObserver((entries) => {
      const next = Math.round(entries[0]?.contentRect.width ?? 0);
      if (Math.abs(next - width) > 2) build(next);
    });
    observer.observe(host);

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      svg?.remove();
      svg = null;
      pen = null;
    };
  }, []);

  return <div className="write-pending-paper" ref={hostRef} aria-hidden="true" />;
}
