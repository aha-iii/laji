import { memo, useCallback, useContext, useLayoutEffect, useMemo, useRef } from "react";
import type { MarkdownViewProps } from "@laji/markdown-contract";

import { MarkdownFileLinksContext, markdownFileLinkChecks } from "../../file-links";
import { useMarkdownLabels } from "../../labels-context";
import { MarkdownWebLinksContext } from "../../web-links";
import { renderMarkdownHtml } from "../pipeline";

const FLASH_MS = 1_200;

interface Props {
  html: string;
  streaming?: boolean;
  onOpenFile?: MarkdownViewProps["onOpenFile"];
}

/** Sanitised Markdown HTML chunk with delegated copy-button and file-link handling. */
function MarkdownHtmlBase({ html, streaming, onOpenFile }: Props) {
  const labels = useMarkdownLabels();
  const checkFileLinks = useContext(MarkdownFileLinksContext);
  const openWebLink = useContext(MarkdownWebLinksContext);
  const rootRef = useRef<HTMLDivElement>(null);
  const canOpenFile = onOpenFile !== undefined;
  const enableFileLinks = canOpenFile && checkFileLinks === null;
  const renderedHtml = useMemo(
    () => renderMarkdownHtml(
      html,
      labels.copy,
      (line, endLine) => endLine ? labels.lines(line, endLine) : labels.line(line),
      enableFileLinks,
    ),
    [html, labels.copy, labels.line, labels.lines, enableFileLinks],
  );
  // A new object makes React replace innerHTML even when the output string is identical.
  const markup = useMemo(() => ({ __html: renderedHtml }), [renderedHtml]);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || !checkFileLinks || !canOpenFile) return;
    const references = [...root.querySelectorAll<HTMLAnchorElement>("a.md-file-reference[data-file-path]")].map((element) => ({
      element,
      path: element.dataset.filePath!,
      title: element.title,
    }));
    if (references.length === 0) return;
    const paths = [...new Set(references.map((ref) => ref.path))];
    const checks = markdownFileLinkChecks(checkFileLinks);
    let active = true;
    const apply = (complete = false) => {
      if (!active) return;
      for (const { element, path, title } of references) {
        const absolutePath = checks.verified.get(path);
        if (!absolutePath) {
          resetFileReference(element, path, title);
          // The chip surface is already in place; only a confirmed miss gives it up.
          element.classList.toggle("md-file-unavailable", checks.missing.has(path));
          if (!complete && !streaming && !checks.missing.has(path)) element.classList.add("md-file-pending");
          continue;
        }
        const line = intAttr(element, "data-file-line");
        const endLine = intAttr(element, "data-file-end-line");
        const location = line === undefined ? "" : endLine ? labels.lines(line, endLine) : labels.line(line);
        element.dataset.filePath = absolutePath;
        element.title = location ? `${absolutePath} (${location})` : absolutePath;
        element.setAttribute("href", "#");
        element.classList.remove("md-file-pending", "md-file-unavailable");
        element.classList.add("md-file-link");
      }
    };
    // Reapply confirmed links before paint when opening a panel remounts this chunk.
    apply();
    // Start cheap filesystem probes on mount. Only the broader search needs the viewport.
    const preflight = !streaming ? checks.preflight(paths).catch(() => new Set<string>()) : null;
    if (preflight) void preflight.then(() => apply());
    const check = () => {
      const finish = () => apply(true);
      // Exact hits are published from inside `refresh`, so the chips light up before the
      // workspace search for the remaining references has answered.
      void checks.refresh(paths, () => apply()).then(finish, finish);
    };

    // Historical chat can mount many messages at once. Resolve links near the viewport.
    const observer = streaming || typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((entries) => {
      if (!active || !entries.some((entry) => entry.isIntersecting)) return;
      observer?.disconnect();
      check();
    }, { rootMargin: "256px" });
    if (observer) observer.observe(root);
    else if (!streaming) check();
    return () => {
      active = false;
      observer?.disconnect();
      for (const { element, path, title } of references) {
        resetFileReference(element, path, title);
      }
    };
  }, [markup, checkFileLinks, canOpenFile, streaming, labels.line, labels.lines]);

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
          onOpenFile?.(path, line, endLine, "file");
        }
        return;
      }
      const webLink = target?.closest<HTMLAnchorElement>("a.md-external-link[href]");
      if (webLink && openWebLink) {
        e.preventDefault();
        openWebLink(webLink.href);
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
    [labels.copied, labels.copyFailed, onOpenFile, openWebLink],
  );
  if (markup.__html.trim() === "") return null;
  const className = streaming ? "md-chunk md-chunk-streaming" : "md-chunk";
  return (
    <div ref={rootRef} className={className} onClick={onClick} dangerouslySetInnerHTML={markup} />
  );
}

/**
 * Chunk boundary: a streamed message only rewrites its tail chunk, so every earlier chunk can
 * skip `renderMarkdownHtml` (and therefore the DOM replacement) until its own text changes.
 * `onOpenFile` is compared by presence, not identity — the renderer re-creates it per commit.
 */
export const MarkdownHtml = memo(
  MarkdownHtmlBase,
  (prev, next) =>
    prev.html === next.html &&
    !!prev.streaming === !!next.streaming &&
    (prev.onOpenFile === undefined) === (next.onOpenFile === undefined),
);

function resetFileReference(element: HTMLAnchorElement, path: string, title: string): void {
  element.removeAttribute("href");
  element.classList.remove("md-file-link", "md-file-pending", "md-file-unavailable");
  element.dataset.filePath = path;
  element.title = title;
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
