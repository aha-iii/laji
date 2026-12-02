import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface Props {
  open: boolean;
  title: string;
  exitLabel: string;
  kind: string;
  label: string;
  zoomLayout: boolean;
  onClose: () => void;
  children: ReactNode;
}

/** Centered floating panel (portaled); draggable title bar; above app chrome (z-index 10100). */
export function RichMediaFullscreenOverlay({
  open,
  title,
  exitLabel,
  kind,
  label,
  zoomLayout,
  onClose,
  children,
}: Props) {
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ pointerId: number; sx: number; sy: number; ox: number; oy: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    setOffset({ x: 0, y: 0 });
    document.documentElement.dataset.rcMediaFullscreen = "1";
    return () => {
      delete document.documentElement.dataset.rcMediaFullscreen;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  const onHeadPointerDown = useCallback((e: PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    dragRef.current = {
      pointerId: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      ox: offset.x,
      oy: offset.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }, [offset.x, offset.y]);

  const onHeadPointerMove = useCallback((e: PointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    setOffset({
      x: d.ox + (e.clientX - d.sx),
      y: d.oy + (e.clientY - d.sy),
    });
  }, []);

  const onHeadPointerUp = useCallback((e: PointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
  }, []);

  const close = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    },
    [onClose],
  );

  if (!open) return null;

  return createPortal(
    <div
      className={`rc-fullscreen-backdrop${zoomLayout ? " rc-fullscreen-backdrop-zoom" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`rc-fullscreen-panel${zoomLayout ? " rc-fullscreen-panel-zoom" : ""}`}
        style={{ transform: `translate(${offset.x}px, ${offset.y}px)` }}
      >
        <header
          className="rc-fullscreen-head rc-fullscreen-head-draggable"
          onPointerDown={onHeadPointerDown}
          onPointerMove={onHeadPointerMove}
          onPointerUp={onHeadPointerUp}
          onPointerCancel={onHeadPointerUp}
        >
          {label.trim() ? (
            <>
              <span className={`rc-fullscreen-badge rc-fullscreen-badge-${kind}`}>{label}</span>
              <span className="rc-fullscreen-title" title={label}>
                {label}
              </span>
            </>
          ) : (
            <span className="rc-fullscreen-title" title={title}>
              {title}
            </span>
          )}
          <span className="rc-fullscreen-head-spacer" />
          <button type="button" className="rc-fullscreen-close" onMouseDown={(e) => e.stopPropagation()} onClick={close}>
            {exitLabel}
          </button>
        </header>
        <div className={`rc-fullscreen-body${zoomLayout ? " rc-fullscreen-body-zoom" : ""}`}>{children}</div>
      </div>
    </div>,
    document.body,
  );
}
