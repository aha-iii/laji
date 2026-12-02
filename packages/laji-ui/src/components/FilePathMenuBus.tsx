import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

import { isBrowserOpenablePath } from "../browser-openable";
import { FilePathContextMenu } from "./FilePathContextMenu";

/**
 * Deep activity-stream rows (Think / Explore / Write …) only know a path; threading the
 * four menu handlers through every hop is not worth it. Rows call `openFilePathMenu`
 * and this host — mounted once next to GlobalDiffDialog — renders the same menu the
 * file chips use. Handlers are supplied by the conversation host via
 * `setFilePathMenuHandlers` (it already owns them as props).
 */

export interface FilePathMenuHandlers {
  onOpenFile(path: string, openMode: "diff" | "file"): void;
  onOpenInBrowser?(path: string): void;
  onCopyFilePath?(path: string): void;
  onRevealInFolder?(path: string): void;
}

interface FilePathMenuData {
  x: number;
  y: number;
  path: string;
}

let listener: ((data: FilePathMenuData) => void) | null = null;
let handlers: FilePathMenuHandlers | null = null;

export function openFilePathMenu(path: string, x: number, y: number): void {
  // Temporary diagnostics: right-click routing is silent when the bus has no listener.
  console.info(`[file-menu] open ${path} listener=${listener !== null} handlers=${handlers !== null}`);
  if (listener === null) return;
  listener({ x, y, path });
}

export function setFilePathMenuHandlers(next: FilePathMenuHandlers | null): void {
  handlers = next;
}

export function GlobalFilePathMenu() {
  const [menu, setMenu] = useState<FilePathMenuData | null>(null);
  useEffect(() => {
    listener = setMenu;
    return () => {
      listener = null;
    };
  }, []);
  if (menu === null || handlers === null) return null;
  const close = () => setMenu(null);
  return createPortal(
    <FilePathContextMenu
      x={menu.x}
      y={menu.y}
      showBrowser={isBrowserOpenablePath(menu.path)}
      onOpenFile={(intent) => handlers?.onOpenFile(menu.path, intent)}
      onOpenInBrowser={
        handlers?.onOpenInBrowser ? () => handlers?.onOpenInBrowser?.(menu.path) : undefined
      }
      onCopyPath={() => {
        if (handlers?.onCopyFilePath) handlers.onCopyFilePath(menu.path);
        else void navigator.clipboard.writeText(menu.path);
      }}
      onRevealInFolder={handlers?.onRevealInFolder ? () => handlers?.onRevealInFolder?.(menu.path) : undefined}
      onClose={close}
    />,
    document.body,
  );
}
