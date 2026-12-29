// Read workspace_session_summaries from lajid state.db for the memory panel.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import type { SessionMemoryRow } from "../shared/desktop-messages";
import { lajiRoot } from "./laji-paths";
import { programBlocked } from "./no-spawn";

export function stateDbPath(): string {
  return path.join(lajiRoot(), "state.db");
}

function sqlEscape(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function parseRows(raw: string): SessionMemoryRow[] {
  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  const out: SessionMemoryRow[] = [];
  for (const line of lines) {
    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const [
      sessionRootRunId,
      title,
      status,
      outcomeExcerpt,
      turnCount,
      updatedAtMs,
      filesJson,
    ] = parts;
    let filesChanged: string[] = [];
    try {
      const parsed = JSON.parse(filesJson ?? "[]") as unknown;
      if (Array.isArray(parsed)) filesChanged = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      filesChanged = [];
    }
    out.push({
      sessionRootRunId: sessionRootRunId ?? "",
      title: title ?? "",
      status: status ?? "unknown",
      outcomeExcerpt: outcomeExcerpt ?? "",
      turnCount: Number.parseInt(turnCount ?? "0", 10) || 0,
      updatedAtMs: Number.parseInt(updatedAtMs ?? "0", 10) || 0,
      filesChanged,
    });
  }
  return out;
}

function queryViaNodeSqlite(dbPath: string, sql: string): SessionMemoryRow[] | null {
  try {
    // Node 22+ / recent Electron; optional at runtime.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require("node:sqlite") as {
      DatabaseSync: new (file: string, options: { readOnly: true }) => {
        prepare(query: string): { all(): Record<string, unknown>[] };
        close(): void;
      };
    };
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare(sql).all();
      return rows.map((r) => {
        let filesChanged: string[] = [];
        const raw = r.files_changed_json;
        if (typeof raw === "string") {
          try {
            const parsed = JSON.parse(raw) as unknown;
            if (Array.isArray(parsed)) filesChanged = parsed.filter((x): x is string => typeof x === "string");
          } catch {
            filesChanged = [];
          }
        }
        return {
          sessionRootRunId: String(r.session_root_run_id ?? ""),
          title: String(r.title ?? ""),
          status: String(r.status ?? "unknown"),
          outcomeExcerpt: String(r.outcome_excerpt ?? ""),
          turnCount: Number(r.turn_count ?? 0) || 0,
          updatedAtMs: Number(r.updated_at_ms ?? 0) || 0,
          filesChanged,
        };
      });
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function queryViaWslSqlite(dbPath: string, sql: string): SessionMemoryRow[] | null {
  // 黑名单环境下探测 `wsl.exe` 会把整棵进程树带走（宿主级阻断，try/catch 拦不住）。
  if (programBlocked("wsl.exe")) return null;
  try {
    const wsl = process.platform === "win32" ? "C:\\Windows\\System32\\wsl.exe" : "wsl";
    if (process.platform === "win32" && !fs.existsSync(wsl)) return null;
    const drive = dbPath[0]?.toLowerCase();
    if (!drive) return null;
    const wslDb =
      process.platform === "win32"
        ? `/mnt/${drive}${dbPath.slice(2).replace(/\\/g, "/")}`
        : dbPath.replace(/\\/g, "/");
    const oneLine = sql.replace(/\s+/g, " ").trim();
    const out = execFileSync(
      wsl,
      [
        "-e",
        "bash",
        "-lc",
        `command -v sqlite3 >/dev/null 2>&1 && sqlite3 -separator $'\\t' ${JSON.stringify(wslDb)} ${JSON.stringify(oneLine)}`,
      ],
      { encoding: "utf8", timeout: 8000, windowsHide: true },
    );
    if (!out.trim()) return [];
    return parseRows(out);
  } catch {
    return null;
  }
}

export function listSessionSummaries(
  workspaceRoot: string,
  limit: number,
  excludeSessionRoot?: string,
): SessionMemoryRow[] {
  const dbPath = stateDbPath();
  if (!fs.existsSync(dbPath)) return [];
  const ws = path.resolve(workspaceRoot);
  const lim = Math.max(1, Math.min(50, Math.floor(limit)));
  const sql = excludeSessionRoot?.trim()
    ? `SELECT session_root_run_id, title, status, outcome_excerpt, turn_count, updated_at_ms, files_changed_json FROM workspace_session_summaries WHERE workspace_root = ${sqlEscape(ws)} AND session_root_run_id != ${sqlEscape(excludeSessionRoot.trim())} ORDER BY updated_at_ms DESC LIMIT ${lim}`
    : `SELECT session_root_run_id, title, status, outcome_excerpt, turn_count, updated_at_ms, files_changed_json FROM workspace_session_summaries WHERE workspace_root = ${sqlEscape(ws)} ORDER BY updated_at_ms DESC LIMIT ${lim}`;

  return queryViaNodeSqlite(dbPath, sql) ?? queryViaWslSqlite(dbPath, sql) ?? [];
}
