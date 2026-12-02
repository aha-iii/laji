import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useT } from "../i18n";

interface Options {
  path: string;
  /** Preview URL already in hand (thumbnail source). */
  src?: string | null;
  /** Loader used when the caller has no preview yet (file chips). */
  load?: () => Promise<string | null>;
  /** Delay before the panel appears, so a mouse passing through does not flash it. */
  delayMs?: number;
}

interface Result {
  /** Spread onto the hovered element. */
  triggerProps: {
    onMouseEnter: React.MouseEventHandler<HTMLElement>;
    onMouseLeave: React.MouseEventHandler<HTMLElement>;
  };
  /** Render next to the trigger. */
  panel: React.ReactNode;
}

const PANEL_GAP = 10;
const VIEWPORT_PAD = 8;
const SHOW_DELAY_MS = 140;

/** Hover-to-enlarge preview for a workspace image (thumbnail or file chip). */
export function useImageHoverPreview({ path, src, load, delayMs = SHOW_DELAY_MS }: Options): Result {
  const t = useT();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const timer = useRef<number | null>(null);
  const request = useRef(0);
  const anchor = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [measureTick, setMeasureTick] = useState(0);

  const clearTimer = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    request.current++;
    clearTimer();
    setOpen(false);
    setPos(null);
  }, [clearTimer]);

  const show = useCallback(() => {
    const requestId = ++request.current;
    clearTimer();
    timer.current = window.setTimeout(() => {
      timer.current = null;
      if (src) {
        setUrl(src);
        setOpen(true);
        return;
      }
      if (!load) return;
      setOpen(true);
      void load().then(
        (loaded) => {
          if (request.current !== requestId) return;
          if (!loaded) {
            setOpen(false);
            return;
          }
          setUrl(loaded);
        },
        () => {
          if (request.current !== requestId) return;
          setOpen(false);
        },
      );
    }, delayMs);
  }, [clearTimer, delayMs, load, src]);

  useEffect(() => () => clearTimer(), [clearTimer]);

  // A floating panel anchored to a stale rect is worse than no panel: close on any scroll/resize.
  useEffect(() => {
    if (!open) return;
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, [hide, open]);

  useLayoutEffect(() => {
    if (!open) return;
    const el = anchor.current;
    const panel = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const w = panel?.offsetWidth ?? 0;
    const h = panel?.offsetHeight ?? 0;
    let left = rect.right + PANEL_GAP;
    if (left + w > window.innerWidth - VIEWPORT_PAD) {
      left = rect.left - w - PANEL_GAP;
    }
    if (left < VIEWPORT_PAD) left = VIEWPORT_PAD;
    let top = rect.top;
    if (top + h > window.innerHeight - VIEWPORT_PAD) {
      top = window.innerHeight - h - VIEWPORT_PAD;
    }
    if (top < VIEWPORT_PAD) top = VIEWPORT_PAD;
    setPos({ left, top });
  }, [open, url, measureTick]);

  const triggerProps = {
    onMouseEnter(e: React.MouseEvent<HTMLElement>) {
      anchor.current = e.currentTarget;
      setUrl(null);
      show();
    },
    onMouseLeave: hide,
  };

  const panel =
    open && document.body
      ? createPortal(
          <div
            ref={panelRef}
            className="image-hover-preview"
            style={{
              left: pos?.left ?? 0,
              top: pos?.top ?? 0,
              visibility: pos ? "visible" : "hidden",
            }}
            role="presentation"
          >
            {url ? (
              <img src={url} alt={basename(path)} onLoad={() => setMeasureTick((n) => n + 1)} />
            ) : (
              <div className="image-hover-preview-loading">{t("composer.attachments.loading")}</div>
            )}
          </div>,
          document.body,
        )
      : null;

  return { triggerProps, panel };
}

function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}
