import { useEffect, useRef } from "react";

import type { AfterglowScene as Scene } from "../../shared/settings";

const SCENES = {
  ribbons: [
    { from: .24, rise: -.29, bend: .16, depth: .025, hue: 219 },
    { from: 1.06, rise: -.60, bend: -.17, depth: .050, hue: 262 },
    { from: 1.13, rise: -.54, bend: -.15, depth: .024, hue: 320 },
  ],
  orbit: [
    { from: .02, rise: -.05, bend: .26, depth: .020, hue: 202 },
    { from: .94, rise: -.16, bend: -.29, depth: .045, hue: 187 },
    { from: .99, rise: -.08, bend: -.22, depth: .020, hue: 239 },
  ],
};

export function AfterglowScene({ scene, motion = false }: { scene: Scene; motion?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d", { alpha: false });
    if (!canvas || !ctx || scene === "still") return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    const bands = SCENES[scene];
    let frame = 0;
    let phase = 0;
    let previous = 0;

    const draw = () => {
      const { width, height } = canvas;
      const backdrop = ctx.createLinearGradient(0, 0, width, height);
      backdrop.addColorStop(0, "#060810");
      backdrop.addColorStop(.5, scene === "orbit" ? "#07111b" : "#0b0b1a");
      backdrop.addColorStop(1, "#060711");
      ctx.fillStyle = backdrop;
      ctx.fillRect(0, 0, width, height);

      bands.forEach(({ from, rise, bend, depth, hue }, index) => {
        const pulse = Math.sin(phase * (.3 + index * .13) + index * 1.7);
        const span = height * depth;
        const spine = new Path2D();
        const curve = (x: number) =>
          height * (from + rise * x + bend * Math.sin(x * Math.PI) + pulse * .035 * Math.cos(x * 3.4 + index));
        for (let step = 0; step <= 48; step += 1) {
          const x = -.1 + step / 40;
          if (step === 0) spine.moveTo(x * width, curve(x));
          else spine.lineTo(x * width, curve(x));
        }

        const light = ctx.createLinearGradient(0, 0, width, 0);
        light.addColorStop(0, `hsl(${hue + 18} 94% 55% / .04)`);
        light.addColorStop(.2, `hsl(${hue + 24} 93% 67% / .65)`);
        light.addColorStop(.56, `hsl(${hue} 90% 73% / .18)`);
        light.addColorStop(.87, `hsl(${hue - 18} 94% 77% / .84)`);
        light.addColorStop(1, `hsl(${hue - 25} 90% 65% / .22)`);
        ctx.strokeStyle = light;
        for (const [scale, alpha] of [[4.6, .12], [2.7, .2], [1.3, .25], [.48, .45], [.10, .94]] as const) {
          ctx.lineWidth = Math.max(.55, span * scale);
          ctx.globalAlpha = alpha;
          ctx.stroke(spine);
        }
        ctx.globalAlpha = .35;
        ctx.lineWidth = Math.max(.55, height * .0014);
        for (const offset of [-.69, .53, .88]) {
          ctx.save();
          ctx.translate(0, span * offset);
          ctx.stroke(spine);
          ctx.restore();
        }
        const glintX = .5 + .36 * Math.sin(phase * .45 + index * 2.1);
        const glintY = curve(glintX);
        const glint = ctx.createRadialGradient(glintX * width, glintY, 0, glintX * width, glintY, width * .15);
        glint.addColorStop(0, `hsl(${hue - 10} 100% 88% / .87)`);
        glint.addColorStop(1, `hsl(${hue - 10} 100% 88% / 0)`);
        ctx.globalAlpha = .67;
        ctx.lineWidth = Math.max(.65, height * .002);
        ctx.strokeStyle = glint;
        ctx.stroke(spine);
        ctx.globalAlpha = 1;
      });
    };

    const resize = () => {
      const { clientWidth: width, clientHeight: height } = canvas;
      if (!width || !height) return;
      const scale = Math.min(window.devicePixelRatio || 1, 1.5, 1600 / width, 1080 / height);
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      draw();
    };
    const tick = (now: number) => {
      if (!previous) previous = now;
      if (now - previous >= 32) {
        phase += Math.min(now - previous, 48) / 1000;
        previous = now;
        draw();
      }
      frame = requestAnimationFrame(tick);
    };
    const sync = () => {
      cancelAnimationFrame(frame);
      previous = 0;
      if (motion && !reduced.matches && document.visibilityState === "visible" && document.hasFocus()) {
        frame = requestAnimationFrame(tick);
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    reduced.addEventListener("change", sync);
    resize();
    sync();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
      reduced.removeEventListener("change", sync);
    };
  }, [motion, scene]);

  return <span className="nd-afterglow-scene" aria-hidden="true">
    {scene !== "still" ? <canvas ref={ref} /> : null}
  </span>;
}
