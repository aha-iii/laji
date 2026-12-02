// `laji-editor://` URL builders and parser.

import { EDITOR_SCHEME } from "./schemes";
import { isAbsolutePath } from "./paths";

export type EditorDeepLink =
  | { action: "open"; workspace: string }
  | { action: "focus"; workspace: string }
  | { action: "file"; workspace: string; relPath: string; line?: number };

export function buildEditorOpenUrl(workspace: string): string {
  if (!isAbsolutePath(workspace)) throw new Error("workspace must be an absolute path");
  const u = new URL(`${EDITOR_SCHEME}://open`);
  u.searchParams.set("workspace", workspace);
  return u.toString();
}

export function buildEditorFocusUrl(workspace: string): string {
  if (!isAbsolutePath(workspace)) throw new Error("workspace must be an absolute path");
  const u = new URL(`${EDITOR_SCHEME}://focus`);
  u.searchParams.set("workspace", workspace);
  return u.toString();
}

/** Open one workspace-relative file in the editor window. */
export function buildEditorFileUrl(workspace: string, relPath: string, line?: number): string {
  if (!isAbsolutePath(workspace)) throw new Error("workspace must be an absolute path");
  const rel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (rel === "" || rel.includes("..")) throw new Error("relPath must be a non-empty workspace-relative path");
  const u = new URL(`${EDITOR_SCHEME}://file`);
  u.searchParams.set("workspace", workspace);
  u.searchParams.set("path", rel);
  if (line !== undefined && Number.isFinite(line) && line > 0) {
    u.searchParams.set("line", String(Math.floor(line)));
  }
  return u.toString();
}

export function parseEditorDeepLink(raw: string): EditorDeepLink | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== `${EDITOR_SCHEME}:`) return null;
  const action = (url.host || url.pathname.replace(/^\/+/, "")).toLowerCase();
  const workspace = url.searchParams.get("workspace");
  if (workspace === null) return null;
  const ws = workspace.trim();
  if (!isAbsolutePath(ws)) return null;

  if (action === "open") return { action: "open", workspace: ws };
  if (action === "focus") return { action: "focus", workspace: ws };
  if (action === "file") {
    const rel = url.searchParams.get("path");
    if (rel === null) return null;
    const relPath = rel.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (relPath === "" || relPath.includes("..")) return null;
    const lineRaw = url.searchParams.get("line");
    const line = lineRaw !== null ? Number.parseInt(lineRaw, 10) : undefined;
    return {
      action: "file",
      workspace: ws,
      relPath,
      line: line !== undefined && Number.isFinite(line) && line > 0 ? line : undefined,
    };
  }
  return null;
}

export function editorDeepLinkFromArgv(argv: readonly string[]): EditorDeepLink | null {
  for (const arg of argv) {
    if (arg.startsWith(`${EDITOR_SCHEME}:`)) {
      const parsed = parseEditorDeepLink(arg);
      if (parsed) return parsed;
    }
  }
  return null;
}
