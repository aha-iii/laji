import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { useT } from "../i18n";

interface Props {
  x: number;
  y: number;
  /** Show "open in external browser". Caller decides from the file extension. */
  showBrowser: boolean;
  /** Open intent: "file" = plain editor open (right file bar), "diff" = force diff (checkpoint → git). */
  onOpenFile(intent: "file" | "diff"): void;
  onOpenInBrowser?(): void;
  onCopyPath(): void;
  /** Show the file in the OS file manager (Explorer / Finder). Omit to hide the item. */
  onRevealInFolder?(): void;
  onClose(): void;
}

/** Right-click menu for a workspace file path (open / diff / browser / copy). */
export function FilePathContextMenu({ x, y, showBrowser, onOpenFile, onOpenInBrowser, onCopyPath, onRevealInFolder, onClose }: Props) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const browser = showBrowser && onOpenInBrowser !== undefined;
  const reveal = onRevealInFolder !== undefined;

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

  const itemCount = 3 + (browser ? 1 : 0) + (reveal ? 1 : 0);
  const clampedX = Math.max(8, Math.min(x, window.innerWidth - 220));
  const clampedY = Math.max(8, Math.min(y, window.innerHeight - (itemCount * 36 + 16)));

  const run = (action: () => void) => {
    action();
    onClose();
  };

  // 诊断（临时）：菜单项点了没有反应时，先看点击到底有没有到这里。
  const tap = (item: string, action: () => void) => {
    console.info(`[file-path-menu] click ${item}`);
    run(action);
  };

  return createPortal(
    <div
      ref={panelRef}
      className="file-path-context-menu"
      role="menu"
      style={{ left: clampedX, top: clampedY }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button type="button" className="file-path-context-menu-item" role="menuitem" onClick={() => tap("open", () => onOpenFile("file"))}>
        {t("files.context.open")}
      </button>
      <button type="button" className="file-path-context-menu-item" role="menuitem" onClick={() => tap("diff", () => onOpenFile("diff"))}>
        {t("files.context.showDiff")}
      </button>
      {browser ? (
        <button
          type="button"
          className="file-path-context-menu-item"
          role="menuitem"
          onClick={() => {
            if (onOpenInBrowser) tap("browser", onOpenInBrowser);
          }}
        >
          {t("files.context.openBrowser")}
        </button>
      ) : null}
      <button type="button" className="file-path-context-menu-item" role="menuitem" onClick={() => tap("copy", onCopyPath)}>
        {t("files.context.copyPath")}
      </button>
      {reveal ? (
        <button
          type="button"
          className="file-path-context-menu-item"
          role="menuitem"
          onClick={() => {
            if (onRevealInFolder) tap("reveal", onRevealInFolder);
          }}
        >
          {t("files.context.reveal")}
        </button>
      ) : null}
    </div>,
    document.body,
  );
}
