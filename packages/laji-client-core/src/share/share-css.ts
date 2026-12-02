import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Laji light tokens so shared HTML matches desktop chat without VS Code host. */
const CORTEX_LIGHT_THEME = `
:root {
  --laji-foreground: #1c1c1c;
  --laji-descriptionForeground: #6e6e6e;
  --laji-sideBar-background: #ffffff;
  --laji-editor-background: #ffffff;
  --laji-editorWidget-background: #ffffff;
  --laji-widget-border: #e6e6e1;
  --laji-panel-border: #e6e6e1;
  --laji-input-background: #ffffff;
  --laji-input-border: #e6e6e1;
  --laji-focusBorder: #0969da;
  --laji-button-background: #0969da;
  --laji-button-foreground: #ffffff;
  --laji-button-hoverBackground: #0860c9;
  --laji-button-secondaryBackground: #f4f4f5;
  --laji-button-secondaryForeground: #1c1c1c;
  --laji-button-secondaryHoverBackground: #efefeb;
  --laji-textLink-foreground: #0969da;
  --laji-errorForeground: #c62828;
  --laji-editorWarning-foreground: #b8860b;
  --laji-testing-iconPassed: #2e7d32;
  --laji-diffEditor-insertedTextBackground: rgba(187, 247, 208, 0.5);
  --laji-diffEditor-removedTextBackground: rgba(254, 202, 202, 0.5);
  --laji-gitDecoration-addedResourceForeground: #16a34a;
  --laji-gitDecoration-deletedResourceForeground: #dc2626;
  --laji-charts-blue: #0969da;
  --laji-textCodeBlock-background: rgba(0, 0, 0, 0.04);
  --laji-editor-font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --laji-editor-font-size: 13px;
  --laji-badge-background: rgba(9, 105, 218, 0.12);
  --laji-badge-foreground: #0969da;
  --laji-list-hoverBackground: rgba(0, 0, 0, 0.04);
  --ui-fg: #1c1c1c;
  --ui-muted: #6e6e6e;
  --ui-muted-strong: #52525b;
  --ui-muted-2: #52525b;
  --ui-border: #e6e6e1;
  --ui-border-light: #efefef;
  --ui-surface: #ffffff;
  --ui-surface-2: #f8f8f8;
  --ui-accent: #0969da;
  --ui-link: #0969da;
  --ui-hover: #efefeb;
  --ui-shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.05), 0 0 0 1px rgba(0, 0, 0, 0.04);
  --ui-shadow-md: 0 4px 16px rgba(0, 0, 0, 0.07), 0 0 0 1px rgba(0, 0, 0, 0.04);
  --nv-link: #0969da;
  --nv-surface: #ffffff;
  --nv-bg: #ffffff;
  --nv-card: #ffffff;
  --nv-border: #e6e6e1;
  --nv-shadow-sm: var(--ui-shadow-sm);
  --nv-shadow-md: var(--ui-shadow-md);
  --nv-transition: 0.15s ease;
  --nv-focus: #0969da;
  --nv-accent: #0969da;
  --nv-warn: #b8860b;
  --nv-ok: #2e7d32;
  --nv-add-fg: #16a34a;
  --nv-del-fg: #dc2626;
  --nv-chat-pad-x: 20px;
  --nv-chat-pad-y: 16px;
}
`;

const SHARE_SHELL_CSS = `
html, body { margin: 0; min-height: 100%; }
body.nd-root.nd-ui-laji {
  background: #ffffff;
  color: var(--ui-fg);
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
.share-scroll {
  max-width: 720px;
  margin: 0 auto;
  padding: 16px var(--nv-chat-pad-x) 48px;
  background: #ffffff;
  min-height: 100vh;
}
.share-foot {
  margin-top: 24px;
  padding-top: 12px;
  border-top: 1px solid var(--ui-border);
  font-size: 11px;
  color: var(--ui-muted);
  text-align: center;
}
.nd-root.nd-ui-laji .user-msg { background: #ffffff; }
.nd-root.nd-ui-laji .run-status { background: #ffffff; }
button.activity-stream-file,
button.explore-step-link,
button.file-diff-fname {
  pointer-events: none;
  cursor: default;
}
`;

const FALLBACK_CHAT_CSS = `
.conversation { display: flex; flex-direction: column; gap: 4px; }
.run { padding: var(--nv-chat-pad-y) var(--nv-chat-pad-x) 12px; }
.run + .run { border-top: 1px solid color-mix(in srgb, var(--nv-border) 65%, transparent); margin-top: 4px; padding-top: calc(var(--nv-chat-pad-y) + 4px); }
.user-msg { background: #fff; border: 1px solid color-mix(in srgb, var(--nv-border) 72%, transparent); box-shadow: var(--nv-shadow-sm); border-radius: 14px; padding: 12px 14px; margin-bottom: 12px; }
.user-msg-body { white-space: pre-wrap; word-break: break-word; font-size: 13.5px; line-height: 1.55; }
.user-msg-meta { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; font-size: 11px; color: var(--ui-muted); }
.mode-pill { padding: 0 6px; border-radius: 8px; text-transform: uppercase; font-size: 10px; letter-spacing: 0.4px; background: rgba(9, 105, 218, 0.12); color: #0969da; }
.assistant { display: flex; flex-direction: column; gap: 12px; }
.assistant-answer { padding: 2px 0 12px; line-height: 1.65; font-size: 14px; }
.markdown-body p { margin: 0 0 10px; }
.markdown-body pre { overflow: auto; margin: 8px 0; padding: 10px 12px; border-radius: 6px; background: rgba(0,0,0,0.04); white-space: pre-wrap; }
.markdown-body code { font-family: ui-monospace, monospace; font-size: 12px; padding: 1px 4px; border-radius: 4px; background: rgba(0,0,0,0.04); }
.activity-stream { display: flex; flex-direction: column; gap: 0; margin: 2px 0 12px; font-size: 13px; line-height: 1.55; }
.activity-stream-line { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 3px 0; }
.activity-stream-action-title { font-weight: 400; color: var(--ui-fg); }
.activity-stream-plain-detail { margin-left: 6px; font-family: ui-monospace, monospace; color: var(--ui-muted); font-size: 12px; }
.activity-stream-file { border: none; background: none; padding: 0 2px; font: inherit; font-family: ui-monospace, monospace; font-size: 12px; color: var(--ui-link); text-decoration: underline; }
.activity-stream-reasoning > summary { list-style: none; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; color: #a1a1aa; font-size: 12.5px; padding: 4px 0; }
.activity-stream-reasoning > summary::-webkit-details-marker { display: none; }
.activity-stream-thought-flat { padding: 5px 8px; margin-left: -8px; border-radius: 8px; font-size: 13px; line-height: 1.55; color: #71717a; white-space: pre-wrap; }
.shell-run-card { margin: 6px 0; border: 1px solid var(--ui-border); border-radius: 12px; background: #fff; overflow: hidden; box-shadow: var(--ui-shadow-sm); }
.shell-run-summary { display: flex; align-items: center; gap: 8px; padding: 10px 14px; font-size: 13px; background: #f8f8f8; border-bottom: 1px solid #efefef; }
.shell-run-card:not([open]) .shell-run-summary { border-bottom: none; }
.shell-run-desc-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.shell-run-tool-badge { font-family: ui-monospace, monospace; font-size: 11px; padding: 2px 7px; border-radius: 6px; color: #6e6e6e; background: rgba(0,0,0,0.04); border: 1px solid #e6e6e1; }
.shell-run-body { border-top: 1px solid #e6e6e1; }
.shell-run-command-block { display: flex; gap: 8px; padding: 10px 12px 6px; font-family: ui-monospace, monospace; font-size: 12px; white-space: pre-wrap; }
.shell-run-prompt { color: #8a8a8a; }
.shell-run-output { max-height: 260px; margin: 0 12px 10px; padding: 10px 12px; border-radius: 8px; border: 1px solid #e6e6e1; font-size: 11.5px; line-height: 1.55; background: #161b22; color: #e6edf3; white-space: pre-wrap; overflow: auto; }
.activity-stream-error { color: #c62828; font-size: 12px; padding: 2px 0; }
.activity-stream-error-title { font-weight: 500; }
.activity-stream-error-body { color: var(--ui-muted); font-size: 11.5px; }
.activity-stream-explore-group { margin: 0 0 6px; }
.activity-stream-explore-head { display: flex; align-items: center; gap: 5px; padding: 4px 0; font-size: 12.5px; color: #a1a1aa; cursor: pointer; }
.activity-stream-explore-body { margin-top: 4px; padding-left: 18px; border-left: 1.5px solid #b3d4fc; }
.explore-step-label { font-size: 13px; color: #71717a; }
.explore-step-details > summary { display: flex; align-items: center; gap: 5px; list-style: none; cursor: pointer; padding: 2px 0; }
.explore-step-details > summary::-webkit-details-marker { display: none; }
.explore-step-details[open] > summary .chev { transform: rotate(90deg); }
.explore-step-body { margin-top: 4px; padding-left: 17px; }
.explore-step-web-meta { display: flex; flex-direction: column; gap: 4px; margin-bottom: 6px; }
.explore-step-web-line { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; font-size: 12px; line-height: 1.45; }
.explore-step-web-k { flex-shrink: 0; color: #a1a1aa; font-size: 11px; text-transform: uppercase; letter-spacing: 0.03em; }
.explore-step-web-v { color: #52525b; word-break: break-word; }
.explore-step-web-link { color: #2563eb; text-decoration: none; }
.explore-step-web-sources-label { margin: 8px 0 4px; font-size: 11px; font-weight: 500; color: #a1a1aa; text-transform: uppercase; letter-spacing: 0.03em; }
.web-source-list { display: flex; flex-direction: column; gap: 6px; }
.web-source-card { display: block; padding: 8px 10px; border: 1px solid #e4e4e7; border-radius: 8px; background: #fafafa; text-decoration: none; }
.web-source-title { display: block; font-size: 12.5px; font-weight: 500; color: #18181b; line-height: 1.35; }
.web-source-domain { display: block; margin-top: 2px; font-size: 11px; color: #2563eb; word-break: break-all; }
.web-source-snippet { display: block; margin-top: 4px; font-size: 11px; color: #71717a; line-height: 1.4; }
.web-fetch-excerpt { margin: 6px 0 0; font-size: 12px; line-height: 1.55; color: #52525b; }
.explore-step-web-output { margin: 0; padding: 8px 10px; max-height: 220px; overflow: auto; font-size: 11px; line-height: 1.45; color: #52525b; background: #f4f4f5; border-radius: 6px; white-space: pre-wrap; word-break: break-word; }
.chev { flex-shrink: 0; opacity: 0.65; }
`;

function lajiRoot(): string | null {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(moduleDir, "../../../.."),
    join(process.cwd(), "..", ".."),
    join(process.cwd()),
  ];
  for (const root of candidates) {
    const styles = join(root, "apps/vscode-extension/webview/src/styles.css");
    if (existsSync(styles)) return root;
  }
  return null;
}

let cachedCss: string | null = null;

/** Chat panel CSS bundled into self-contained share HTML (matches webview + cortex skin). */
export function loadSharePageCss(): string {
  if (cachedCss) return cachedCss;
  const root = lajiRoot();
  if (root) {
    try {
      const styles = readFileSync(join(root, "apps/vscode-extension/webview/src/styles.css"), "utf8");
      const ui = readFileSync(join(root, "apps/vscode-extension/webview/src/ui-styles.css"), "utf8");
      cachedCss = `${CORTEX_LIGHT_THEME}${SHARE_SHELL_CSS}${styles}\n${ui}`;
      return cachedCss;
    } catch {
      /* fall through */
    }
  }
  cachedCss = `${CORTEX_LIGHT_THEME}${SHARE_SHELL_CSS}${FALLBACK_CHAT_CSS}`;
  return cachedCss;
}
