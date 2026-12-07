/**
 * 整页接一次 Cmd+V：凡是「拖进来 / 选文件」的上传位，都该能直接粘。
 *
 * 剪贴板里可能是一批文件（资源管理器复制过来的），也可能只是一段文本
 * （从文档、聊天窗口里选中的剧本正文）。两种都要接住，否则粘完毫无反应。
 */

import { useEffect, useRef } from "react";

/** 剪贴板里的文件：`files` 常为空（复制的是单个文件/图片时走 items）。 */
export function filesFromClipboard(data: DataTransfer | null): File[] {
  if (data === null) return [];
  const direct = Array.from(data.files ?? []);
  if (direct.length > 0) return direct;
  const out: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file !== null) out.push(file);
  }
  return out;
}

/** 焦点在输入框里时，粘贴是在编辑文字，不能被整页监听截走。 */
function isEditing(el: Element | null): boolean {
  if (el === null) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return (el as HTMLElement).isContentEditable === true;
}

export type PasteInHandlers = {
  /** 这一屏是不是当前屏：同时挂载的其它屏不该抢粘贴。 */
  active: boolean;
  onFiles: (files: readonly File[]) => void;
  /** 只有文本、没有文件时走这里；不给就什么也不做，保持浏览器默认。 */
  onText?: (text: string) => void;
};

export function usePasteIn(handlers: PasteInHandlers): void {
  const latest = useRef(handlers);
  latest.current = handlers;

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const h = latest.current;
      if (!h.active || isEditing(document.activeElement)) return;
      const files = filesFromClipboard(e.clipboardData);
      if (files.length > 0) {
        e.preventDefault();
        h.onFiles(files);
        return;
      }
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (h.onText === undefined || text.trim() === "") return;
      e.preventDefault();
      h.onText(text);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);
}
