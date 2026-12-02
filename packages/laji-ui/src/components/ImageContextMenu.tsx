import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { useT } from "../i18n";

interface Props {
  open: boolean;
  x: number;
  y: number;
  onClose(): void;
  onCopy(): void;
  onDownload(): void;
  disabled?: boolean;
}

/** Fixed-position menu for inline image copy / download (Cursor-style). */
export function ImageContextMenu({ open, x, y, onClose, onCopy, onDownload, disabled = false }: Props) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (panelRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  if (!open) return null;

  const clampedX = Math.max(8, Math.min(x, window.innerWidth - 180));
  const clampedY = Math.max(8, Math.min(y, window.innerHeight - 88));

  return createPortal(
    <div
      ref={panelRef}
      className="inline-image-context-menu"
      role="menu"
      style={{ left: clampedX, top: clampedY }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button
        type="button"
        className="inline-image-context-menu-item"
        role="menuitem"
        disabled={disabled}
        onClick={() => {
          onCopy();
          onClose();
        }}
      >
        {t("image.context.copy")}
      </button>
      <button
        type="button"
        className="inline-image-context-menu-item"
        role="menuitem"
        disabled={disabled}
        onClick={() => {
          onDownload();
          onClose();
        }}
      >
        {t("image.context.download")}
      </button>
    </div>,
    document.body,
  );
}
