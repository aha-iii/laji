import { useEffect, useMemo, useState } from "react";

import { renderDiffFenceHtml } from "../diff-fence-html";
import { escapeHtml } from "../pipeline";
import { looksLikeTextTree } from "../parse-flow";
import { highlightCodeInner, shikiLangId } from "../shiki-highlight";
import type { CodeRichBlock, RichContentRenderProps } from "../types";
import { FileTypeIcon } from "./FileTypeIcon";
import { RichCopyButton } from "./RichCopyButton";
import { useMarkdownLabels } from "../../labels-context";
import { decideDark, surfaceLuma } from "./code-theme";

function isDiagramCodeBlock(block: CodeRichBlock): boolean {
  return looksLikeTextTree(block.text);
}

/** Luma of the surface a fence paints on, or null when the host exposes no palette. */
function hostSurfaceLuma(): number | null {
  const root = getComputedStyle(document.documentElement);
  return surfaceLuma(
    (name) => root.getPropertyValue(name),
    getComputedStyle(document.body).backgroundColor,
  );
}

/** Light or dark for the syntax palette — see `code-theme.ts` for why CSS cannot fix this. */
function readDarkSurface(): boolean {
  if (typeof document === "undefined") return false;
  return decideDark({
    themeAttr: document.documentElement.dataset.theme,
    surfaceLuma: hostSurfaceLuma(),
    prefersDark: typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches,
  });
}

function useDarkTheme(): boolean {
  const [dark, setDark] = useState(readDarkSurface);
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setDark(readDarkSurface());
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(root, { attributes: true, attributeFilter: ["data-theme", "style", "class"] });
    // A host that owns the palette (VS Code) swaps themes by re-injecting its tokens as a
    // `<style>` in `<head>` — no attribute on `<html>`, so the observer above never fires.
    obs.observe(document.head, { childList: true, subtree: true, characterData: true });
    const media = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
    media?.addEventListener("change", sync);
    return () => {
      obs.disconnect();
      media?.removeEventListener("change", sync);
    };
  }, []);
  return dark;
}

const PLAIN_LANG = new Set(["", "text", "txt", "plaintext", "plain"]);

/**
 * Fences longer than this start truncated, mirroring the write-diff footer bar
 * (「查看更多（再显示 N 行）」): same 24-line cap as diff PREVIEW_COLLAPSED, same
 * one-click reveal-all, no fade and no floating button.
 */
const CODE_COLLAPSE_LINES = 24;

/**
 * Streaming deltas arrive far faster than a fence needs re-coloring: while the model writes, the
 * block text changes every few dozen milliseconds and each change re-runs a full Shiki pass.
 * Wait for the text to settle instead — the last delta inside this window still highlights, and
 * the closing delta (streaming → false) highlights at once, so nothing is left uncolored.
 */
const STREAM_HIGHLIGHT_SETTLE_MS = 200;

/** Fenced code block. Language row only for real grammars; color from Shiki. */
export function CodeBlockView({ block, onCodeContextMenu, streaming }: RichContentRenderProps<CodeRichBlock>) {
  const language = block.language.trim().split(/\s+/)[0] ?? "";
  const langLower = language.toLowerCase();
  const isDiff = langLower === "diff" || langLower === "patch";
  const diagram = isDiagramCodeBlock(block) || langLower === "diagram";
  const hideHeadMeta = diagram || isDiff || langLower === "mermaid" || PLAIN_LANG.has(langLower);
  const canHighlight = !diagram && !isDiff && shikiLangId(language) != null;
  const dark = useDarkTheme();
  const labels = useMarkdownLabels();
  const [colored, setColored] = useState<{ text: string; html: string } | null>(null);
  const lines = useMemo(() => block.text.split("\n"), [block.text]);
  const lineCount = lines.length;
  const foldable = lineCount > CODE_COLLAPSE_LINES;
  const [expanded, setExpanded] = useState(false);
  const collapsed = foldable && !expanded;
  const displayedText = useMemo(
    () => (collapsed ? lines.slice(0, CODE_COLLAPSE_LINES).join("\n") : block.text),
    [collapsed, lines, block.text],
  );

  useEffect(() => {
    if (!canHighlight) {
      setColored(null);
      return;
    }
    let cancel = false;
    const run = () => {
      highlightCodeInner(displayedText, language, dark).then((html) => {
        if (cancel || html === null) return;
        setColored({ text: displayedText, html });
      }).catch(() => {
        if (!cancel) setColored(null);
      });
    };
    if (streaming) {
      const timer = setTimeout(run, STREAM_HIGHLIGHT_SETTLE_MS);
      return () => {
        cancel = true;
        clearTimeout(timer);
      };
    }
    run();
    return () => {
      cancel = true;
    };
  }, [displayedText, language, dark, canHighlight, streaming]);

  // Only paint a highlight that belongs to the text on screen: while the stream is ahead of
  // Shiki, the previous result must not keep showing the older code.
  const coloredHtml = colored && colored.text === displayedText ? colored.html : null;
  const body = isDiff ? renderDiffFenceHtml(displayedText) : (coloredHtml ?? escapeHtml(displayedText));

  return (
    <div
      className={`code-block rc-code rc-code--lang${diagram ? " rc-code--diagram" : ""}${isDiff ? " rc-code--diff" : ""}${hideHeadMeta ? " rc-code--minimal-head" : ""}`}
      onContextMenu={
        onCodeContextMenu
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              onCodeContextMenu({ language: langLower, text: block.text, x: e.clientX, y: e.clientY });
            }
          : undefined
      }
    >
      {hideHeadMeta ? <RichCopyButton text={block.text} /> : null}
      {!hideHeadMeta ? (
        <div className="rc-code-head">
          <div className="rc-code-head-left">
            <FileTypeIcon language={language} />
            <span className="rc-lang-badge">{language}</span>
          </div>
          <RichCopyButton text={block.text} className="rc-card-copy rc-code-head-copy" />
        </div>
      ) : null}
      <pre className={`rc-code-body${foldable ? " rc-code-body--fold" : ""}`}>
        <code
          className={coloredHtml ? "shiki-code" : isDiff ? "hljs language-diff" : undefined}
          dangerouslySetInnerHTML={{ __html: body }}
        />
      </pre>
      {foldable && collapsed ? (
        <button
          type="button"
          className="rc-code-more-bar"
          onClick={() => setExpanded(true)}
          aria-label={`${labels.codeViewMore} (${labels.codeShowMore(lineCount - CODE_COLLAPSE_LINES)})`}
        >
          {labels.codeViewMore}
          <span className="rc-code-more-count">({labels.codeShowMore(lineCount - CODE_COLLAPSE_LINES)})</span>
        </button>
      ) : null}
    </div>
  );
}
