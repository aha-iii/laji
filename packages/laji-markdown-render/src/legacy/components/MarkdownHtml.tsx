import { useCallback, useMemo } from "react";

import { useMarkdownLabels } from "../../labels-context";
import { renderMarkdownHtml } from "../pipeline";

const FLASH_MS = 1_200;

interface Props {
  html: string;
  streaming?: boolean;
  onOpenFile?: (path: string, line?: number, endLine?: number) => void;
}

/** Sanitised Markdown HTML chunk with delegated copy-button and file-link handling. */
export function MarkdownHtml({ html, streaming, onOpenFile }: Props) {
  const labels = useMarkdownLabels();
  const safeHtml = useMemo(() => renderMarkdownHtml(html, labels.copy), [html, labels.copy]);
  const onClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      const fileLink = target?.closest<HTMLAnchorElement>("a.md-file-link");
      if (fileLink) {
        e.preventDefault();
        const path = fileLink.getAttribute("data-file-path");
        if (path) {
          const line = intAttr(fileLink, "data-file-line");
          const endLine = intAttr(fileLink, "data-file-end-line");
          onOpenFile?.(path, line, endLine);
        }
        return;
      }
      const btn = target?.closest<HTMLButtonElement>("button.code-copy");
      if (!btn) return;
      const pre = btn.closest(".code-block, .rc-code")?.querySelector("pre");
      const code = pre?.textContent ?? "";
      void navigator.clipboard.writeText(code).then(
        () => flash(btn, labels.copied),
        () => flash(btn, labels.copyFailed),
      );
      btn.blur();
    },
    [labels.copied, labels.copyFailed],
  );
  if (safeHtml.trim() === "") return null;
  return (
    <div className={streaming ? "md-chunk md-chunk-streaming" : "md-chunk"} onClick={onClick} dangerouslySetInnerHTML={{ __html: safeHtml }} />
  );
}

function intAttr(el: HTMLElement, name: string): number | undefined {
  const raw = el.getAttribute(name);
  if (raw === null || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function flash(btn: HTMLButtonElement, label: string): void {
  const originalTitle = btn.getAttribute("title") ?? "";
  const originalAria = btn.getAttribute("aria-label") ?? "";
  btn.setAttribute("title", label);
  btn.setAttribute("aria-label", label);
  setTimeout(() => {
    btn.setAttribute("title", originalTitle);
    btn.setAttribute("aria-label", originalAria || originalTitle);
  }, FLASH_MS);
}
