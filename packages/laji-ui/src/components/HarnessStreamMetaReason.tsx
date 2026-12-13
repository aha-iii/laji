import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";

import { useT } from "../i18n";
import { Icon } from "./Icon";

/** Only one harness meta popover open at a time (timeline may have many rows). */
let dismissOpenPopover: (() => void) | null = null;

interface Props {
  /** Summary label on the row (已拒绝 / 已取消). */
  label: string;
  metaClass: string;
  /** Popover body (localized). */
  detail: string;
  /** Popover header accent (`denied` | `cancelled`). */
  tone?: "denied" | "cancelled";
}

/** Clickable harness meta + fixed popover (avoids `harness-stream-body` overflow clip). */
export function HarnessStreamMetaReason({ label, metaClass, detail, tone }: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const close = useCallback(() => {
    setOpen(false);
    if (dismissOpenPopover === close) dismissOpenPopover = null;
  }, []);

  const toggle = useCallback(
    (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setOpen((v) => {
        if (v) return false;
        dismissOpenPopover?.();
        dismissOpenPopover = close;
        return true;
      });
    },
    [close],
  );

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const anchor = anchorRef.current;
    const panel = panelRef.current;
    if (!anchor || !panel) return;
    const a = anchor.getBoundingClientRect();
    const p = panel.getBoundingClientRect();
    const pad = 8;
    const gap = 6;
    let left = a.left;
    let top = a.bottom + gap;
    if (left + p.width > window.innerWidth - pad) {
      left = Math.max(pad, a.right - p.width);
    }
    if (top + p.height > window.innerHeight - pad) {
      top = Math.max(pad, a.top - p.height - gap);
    }
    setPos({ top, left });
  }, [open, detail]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: globalThis.MouseEvent) => {
      const t = e.target as Node;
      if (anchorRef.current?.contains(t) || panelRef.current?.contains(t)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const id = window.setTimeout(() => document.addEventListener("mousedown", onDoc), 0);
    window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(id);
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  return (
    <span className="harness-stream-meta-wrap">
      <button
        ref={anchorRef}
        type="button"
        className={`${metaClass} harness-stream-meta--clickable`.trim()}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`${label} · ${t("stream.harnessMetaViewReason")}`}
        onClick={toggle}
      >
        {label}
      </button>
      {open
        ? createPortal(
            <div
              ref={panelRef}
              className="harness-stream-meta-popover-panel harness-stream-meta-popover-panel--fixed"
              data-tone={tone}
              role="dialog"
              aria-labelledby="harness-meta-reason-title"
              style={
                pos
                  ? { top: pos.top, left: pos.left, visibility: "visible" }
                  : { top: 0, left: 0, visibility: "hidden" }
              }
            >
              <div className="harness-stream-meta-popover-head">
                <span id="harness-meta-reason-title" className="harness-stream-meta-popover-title">
                  {label}
                </span>
                <button
                  type="button"
                  className="harness-stream-meta-popover-close"
                  aria-label={t("stream.harnessMetaPopoverClose")}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    close();
                  }}
                >
                  <Icon name="x" size={12} />
                </button>
              </div>
              <p className="harness-stream-meta-popover-body">{detail}</p>
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}
