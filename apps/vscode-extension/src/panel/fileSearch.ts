// Workspace file index for the inline `@` mention picker. Uses VS Code's
// `findFiles` (respects `.gitignore`) with a short TTL cache; open tabs are
// boosted in ranking so recently edited files surface first.

import * as vscode from "vscode";

import { rankFiles } from "@laji/client-core/shared/file-search";

import { FILE_PICK_EXCLUDE, FILE_PICK_LIMIT, openWorkspaceFiles, relativeInside, workspaceRoot } from "./context";

const FILE_LIST_TTL_MS = 10_000;
const OPEN_FILE_BOOST = 50;

interface CacheEntry {
  root: string;
  atMs: number;
  files: string[];
}

let cache: CacheEntry | null = null;

async function listWorkspaceFiles(root: string): Promise<string[]> {
  const now = Date.now();
  if (cache && cache.root === root && now - cache.atMs < FILE_LIST_TTL_MS) {
    return cache.files;
  }
  const uris = await vscode.workspace.findFiles("**/*", FILE_PICK_EXCLUDE, FILE_PICK_LIMIT);
  const files = uris
    .map((u) => relativeInside(root, u))
    .filter((p): p is string => p !== null)
    .sort((a, b) => a.localeCompare(b));
  cache = { root, atMs: now, files };
  return files;
}

/** Fuzzy-ranked workspace-relative paths for the inline `@` picker. */
export async function searchWorkspaceFiles(query: string, limit: number): Promise<string[]> {
  const root = workspaceRoot();
  if (!root) return [];
  const cap = Math.min(200, Math.max(1, Math.floor(limit)));
  const files = await listWorkspaceFiles(root);
  const trimmed = query.trim();
  if (trimmed === "") {
    const open = openWorkspaceFiles(root);
    const rest = files.filter((p) => !open.includes(p));
    return [...open, ...rest].slice(0, cap);
  }
  const ranked = rankFiles(files, trimmed, cap * 2);
  const openSet = new Set(openWorkspaceFiles(root));
  ranked.sort((a, b) => {
    const ao = openSet.has(a.path) ? OPEN_FILE_BOOST : 0;
    const bo = openSet.has(b.path) ? OPEN_FILE_BOOST : 0;
    return b.score + bo - (a.score + ao) || a.path.localeCompare(b.path);
  });
  return ranked.slice(0, cap).map((m) => m.path);
}

/** Drop cached index after workspace folder changes. */
export function invalidateFileSearchCache(): void {
  cache = null;
}
