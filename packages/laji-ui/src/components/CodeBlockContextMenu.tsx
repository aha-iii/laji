import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { useT } from "../i18n";

interface Props {
  x: number;
  y: number;
  /** Show "open in external browser" — caller decides from the code language. */
  showBrowser: boolean;
  onOpenInBrowser(): void;
  onOpenInSystem(): void;
  onCopyCode(): void;
  /** Show the saved snippet file in the OS file manager. Omit to hide the item. */
  onRevealSnippet?(): void;
  onClose(): void;
}

/** Right-click menu for a chat code fence (browser / system app / copy). */
export function CodeBlockContextMenu({ x, y, showBrowser, onOpenInBrowser, onOpenInSystem, onCopyCode, onRevealSnippet, onClose }: Props) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const reveal = onRevealSnippet !== undefined;

  useEffect(() => {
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
  }, [onClose]);

  const itemCount = 2 + (showBrowser ? 1 : 0) + (reveal ? 1 : 0);
  const clampedX = Math.max(8, Math.min(x, window.innerWidth - 220));
  const clampedY = Math.max(8, Math.min(y, window.innerHeight - (itemCount * 36 + 16)));

  const run = (action: () => void) => {
    action();
    onClose();
  };

  return createPortal(
    <div
      ref={panelRef}
      className="file-path-context-menu"
      role="menu"
      style={{ left: clampedX, top: clampedY }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {showBrowser ? (
        <button type="button" className="file-path-context-menu-item" role="menuitem" onClick={() => run(onOpenInBrowser)}>
          {t("files.context.openBrowser")}
        </button>
      ) : null}
      <button type="button" className="file-path-context-menu-item" role="menuitem" onClick={() => run(onOpenInSystem)}>
        {t("code.context.openSystem")}
      </button>
      <button type="button" className="file-path-context-menu-item" role="menuitem" onClick={() => run(onCopyCode)}>
        {t("code.context.copy")}
      </button>
      {reveal ? (
        <button
          type="button"
          className="file-path-context-menu-item"
          role="menuitem"
          onClick={() => {
            if (onRevealSnippet) run(onRevealSnippet);
          }}
        >
          {t("files.context.reveal")}
        </button>
      ) : null}
    </div>,
    document.body,
  );
}
