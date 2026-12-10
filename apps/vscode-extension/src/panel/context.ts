// Implicit context collection: workspace root, open editor files for
// `CreateRun.hints.open_files`, and the active editor / selection shown in the
// composer. Only `file:` documents inside the workspace root are sent; the
// daemon resolves them relative to `workspace_root`.
//
// Empty VS Code windows (no folder opened) use the built-in Workbench scratch
// space under the Laji data directory — same role as `userData/workbench` in
// laji-agent desktop.

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

import type { EditorContext } from "../shared/model";
import { EMPTY_EDITOR_CONTEXT } from "../shared/model";
import {
  WORKBENCH_DISPLAY_NAME,
  workbenchRootPath,
} from "./laji-data-root";

export { WORKBENCH_DIR_NAME, WORKBENCH_DISPLAY_NAME, lajiDataRoot, workbenchRootPath } from "./laji-data-root";

let workbenchRoot: string | null = null;

/** Create `…/laji/workbench` once at activation; used when no VS Code folder is open. */
export function initWorkbenchRoot(_context: vscode.ExtensionContext): void {
  workbenchRoot = workbenchRootPath();
  fs.mkdirSync(workbenchRoot, { recursive: true });
}

export function isUsingWorkbenchRoot(): boolean {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return !(folder && folder.uri.scheme === "file") && workbenchRoot !== null;
}

export function workspaceRoot(): string | null {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder && folder.uri.scheme === "file") return folder.uri.fsPath;
  return workbenchRoot;
}

export function workspaceName(): string {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder && folder.uri.scheme === "file") return folder.name;
  if (workbenchRoot) return WORKBENCH_DISPLAY_NAME;
  return "no workspace";
}

/** All `file:` workspace folders (binary discovery searches each one's `target/release`). */
export function workspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
}

/** Snapshot of the active editor for the composer context chips. */
export function editorContext(root: string | null): EditorContext {
  const editor = vscode.window.activeTextEditor;
  if (!editor || root === null) return EMPTY_EDITOR_CONTEXT;
  const rel = relativeInside(root, editor.document.uri);
  if (!rel) return EMPTY_EDITOR_CONTEXT;
  const sel = editor.selection;
  const selection =
    sel.isEmpty
      ? null
      : {
          startLine: sel.start.line + 1,
          // A selection ending at column 0 of the next line does not include that line.
          endLine: sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1,
          text: editor.document.getText(sel),
        };
  return { path: rel, languageId: editor.document.languageId, selection };
}

/** Files offered by the `@` picker: workspace files minus the usual generated / dependency directories. */
export const FILE_PICK_EXCLUDE = "**/{node_modules,target,dist,.git,build,out,.next,__pycache__}/**";
export const FILE_PICK_LIMIT = 5_000;

export async function pickWorkspaceFile(root: string): Promise<string | null> {
  const uris = await vscode.workspace.findFiles("**/*", FILE_PICK_EXCLUDE, FILE_PICK_LIMIT);
  const items = uris
    .map((u) => relativeInside(root, u))
    .filter((p): p is string => p !== null)
    .sort((a, b) => a.localeCompare(b))
    .map((p) => ({ label: path.posix.basename(p), description: path.posix.dirname(p) === "." ? "" : path.posix.dirname(p), path: p }));
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: "Attach a workspace file to the prompt (@path)",
    matchOnDescription: true,
  });
  return picked?.path ?? null;
}

/** Relative paths of open text tabs inside `root`, active editor first, de-duplicated. */
export function openWorkspaceFiles(root: string): string[] {
  const out: string[] = [];
  const push = (uri: vscode.Uri | undefined) => {
    const rel = relativeInside(root, uri);
    if (rel && !out.includes(rel)) out.push(rel);
  };
  push(vscode.window.activeTextEditor?.document.uri);
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (input instanceof vscode.TabInputText) {
        push(input.uri);
      } else if (input instanceof vscode.TabInputTextDiff) {
        push(input.modified);
      }
    }
  }
  return out;
}

export function relativeInside(root: string, uri: vscode.Uri | undefined): string | null {
  if (!uri || uri.scheme !== "file") return null;
  const rel = path.relative(root, uri.fsPath);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

export interface DiagnosticHint {
  path: string;
  line: number;
  column: number;
  severity: string;
  message: string;
  source: string;
}

export interface TerminalHint {
  name: string;
  cwd: string;
  last_command: string;
  last_exit_code: number;
}

const terminalHistory = new Map<string, { lastCommand: string; lastExitCode: number }>();

/** Record a finished shell command from VS Code terminal shell integration. */
export function recordTerminalCommand(name: string, command: string, exitCode: number): void {
  terminalHistory.set(name, { lastCommand: command, lastExitCode: exitCode });
}

function severityLabel(sev: vscode.DiagnosticSeverity): string {
  switch (sev) {
    case vscode.DiagnosticSeverity.Error:
      return "error";
    case vscode.DiagnosticSeverity.Warning:
      return "warning";
    case vscode.DiagnosticSeverity.Information:
      return "info";
    default:
      return "hint";
  }
}

function severityRank(sev: string): number {
  switch (sev) {
    case "error":
      return 0;
    case "warning":
      return 1;
    case "info":
      return 2;
    default:
      return 3;
  }
}

/** Problems panel diagnostics inside `root`, capped and sorted error-first. */
export function workspaceDiagnostics(root: string, maxItems = 40): DiagnosticHint[] {
  const out: DiagnosticHint[] = [];
  for (const [uri, diags] of vscode.languages.getDiagnostics()) {
    const rel = relativeInside(root, uri);
    if (!rel) continue;
    for (const d of diags) {
      if (d.severity === vscode.DiagnosticSeverity.Hint) continue;
      out.push({
        path: rel,
        line: d.range.start.line + 1,
        column: d.range.start.character + 1,
        severity: severityLabel(d.severity),
        message: d.message,
        source: d.source ?? "",
      });
    }
  }
  out.sort(
    (a, b) =>
      severityRank(a.severity) - severityRank(b.severity) ||
      a.path.localeCompare(b.path) ||
      a.line - b.line,
  );
  return out.slice(0, maxItems);
}

function terminalCwd(term: vscode.Terminal): string {
  const cwd = term.shellIntegration?.cwd;
  if (!cwd) return "";
  if (typeof cwd === "string") return cwd;
  return cwd.fsPath ?? "";
}

/** Snapshot of integrated terminals for CreateRun ContextHints. */
export function workspaceTerminals(): TerminalHint[] {
  return vscode.window.terminals.map((t) => {
    const hist = terminalHistory.get(t.name);
    return {
      name: t.name,
      cwd: terminalCwd(t),
      last_command: hist?.lastCommand ?? "",
      last_exit_code: hist?.lastExitCode ?? -1,
    };
  });
}
