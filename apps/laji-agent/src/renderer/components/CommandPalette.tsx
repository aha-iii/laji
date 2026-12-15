// Command palette (Ctrl/Cmd+K): commands, workspaces ("spaces") and recent
// sessions in one list, filtered with the same fuzzy ranking as the file picker.

import { useEffect, useMemo, useRef, useState } from "react";

import { fuzzyScore } from "../../shared/file-search";
import type { RunListEntry } from "../../shared/run-list";
import type { RecentWorkspace } from "../../shared/state";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";

export interface PaletteCommand {
  id: string;
  labelKey: MessageKey;
  run(): void;
}

interface Props {
  commands: PaletteCommand[];
  workspaces: RecentWorkspace[];
  runs: RunListEntry[];
  onOpenWorkspace(path: string): void;
  onOpenRun(run: RunListEntry): void;
  onOpenEditor?(path: string): void;
  onClose(): void;
}

type Row =
  | { kind: "command"; key: string; label: string; secondary: string; run(): void }
  | { kind: "space"; key: string; label: string; secondary: string; run(): void }
  | { kind: "run"; key: string; label: string; secondary: string; searchTexts: readonly string[]; run(): void };

const MAX_PER_SECTION = 8;

export function CommandPalette({ commands, workspaces, runs, onOpenWorkspace, onOpenRun, onOpenEditor, onClose }: Props) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const rows = useMemo<Row[]>(() => {
    const all: Row[] = [
      ...commands.map((c) => ({ kind: "command" as const, key: `c:${c.id}`, label: t(c.labelKey), secondary: "", run: c.run })),
      ...workspaces.map((w) => ({
        kind: "space" as const,
        key: `w:${w.path}`,
        label: w.name,
        secondary: onOpenEditor ? `${w.path} · ${t("cmd.openEditor")}` : w.path,
        run: () => onOpenWorkspace(w.path),
      })),
      ...runs.map((r) => ({
        kind: "run" as const,
        key: `r:${r.runId}`,
        label: r.title,
        secondary: r.runId.slice(0, 8),
        searchTexts: r.turnPrompts ?? [],
        run: () => onOpenRun(r),
      })),
    ];
    const q = query.trim();
    if (q === "") {
      return [
        ...all.filter((r) => r.kind === "command"),
        ...all.filter((r) => r.kind === "space").slice(0, MAX_PER_SECTION),
        ...all.filter((r) => r.kind === "run").slice(0, MAX_PER_SECTION),
      ];
    }
    const scored = all.map((row) => {
      const { score, matchedTurn } = scoreRow(row, q);
      if (matchedTurn !== "") return { row: { ...row, secondary: matchExcerpt(matchedTurn, q) }, score };
      return { row, score };
    });
    return scored
      .filter((x): x is { row: Row; score: number } => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.row)
      .slice(0, 3 * MAX_PER_SECTION);
  }, [commands, workspaces, runs, query, t, onOpenWorkspace, onOpenRun, onOpenEditor]);

  useEffect(() => {
    setIndex(0);
  }, [query]);

  const activate = (row: Row | undefined) => {
    if (!row) return;
    onClose();
    row.run();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setIndex((i) => Math.min(rows.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIndex((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      activate(rows[index]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  let lastKind: Row["kind"] | null = null;

  return (
    <div className="nd-overlay" onMouseDown={onClose}>
      <div className="nd-dialog" onMouseDown={(e) => e.stopPropagation()}>
        <input ref={inputRef} value={query} placeholder={t("palette.placeholder")} onChange={(e) => setQuery(e.target.value)} onKeyDown={onKeyDown} spellCheck={false} />
        <div className="nd-dialog-list">
          {rows.length === 0 && <div className="nd-dialog-section">{t("palette.empty")}</div>}
          {rows.map((row, i) => {
            const header = row.kind !== lastKind ? sectionLabel(t, row.kind) : null;
            lastKind = row.kind;
            return (
              <div key={row.key}>
                {header && <div className="nd-dialog-section">{header}</div>}
                <button className={`nd-dialog-item ${i === index ? "selected" : ""}`} onMouseEnter={() => setIndex(i)} onClick={() => activate(row)}>
                  <span className="primary">{row.label}</span>
                  {row.secondary !== "" && <span className="secondary">{row.secondary}</span>}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** 标题/空间/命令沿用路径式模糊分；会话行额外对每一轮 prompt 打分：
 *  整串包含的内容命中排最前，子序列命中算弱命中，保证「这段话就在某个 run
 *  里」的会话能被搜到。命中轮的原文摘录替换 runId 显示在副行。 */
function scoreRow(row: Row, q: string): { score: number; matchedTurn: string } {
  const titleScore = fuzzyScore(q, `${row.label} ${row.secondary}`);
  if (row.kind !== "run" || row.searchTexts.length === 0) return { score: titleScore ?? 0, matchedTurn: "" };
  let bestTurn = "";
  let bestTurnScore = 0;
  for (const text of row.searchTexts) {
    const s = contentScore(q, text);
    if (s !== null && s > bestTurnScore) {
      bestTurnScore = s;
      bestTurn = text;
    }
  }
  if (titleScore !== null && (bestTurn === "" || titleScore >= bestTurnScore)) return { score: titleScore, matchedTurn: "" };
  return { score: bestTurnScore, matchedTurn: bestTurn };
}

const CONTENT_CONTAINS_SCORE = 200;
const CONTENT_FUZZY_CAP = 60;

function contentScore(query: string, text: string): number | null {
  const q = query.toLowerCase();
  if (q === "") return null;
  if (text.toLowerCase().includes(q)) return CONTENT_CONTAINS_SCORE;
  const fuzzy = fuzzyScore(query, text);
  return fuzzy === null ? null : Math.min(fuzzy, CONTENT_FUZZY_CAP);
}

function matchExcerpt(text: string, query: string): string {
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  const start = idx >= 0 ? Math.max(0, idx - 16) : 0;
  const slice = text.slice(start, start + 64).trim();
  return `${start > 0 ? "…" : ""}${slice}${start + 64 < text.length ? "…" : ""}`;
}

function sectionLabel(t: (k: MessageKey) => string, kind: Row["kind"]): string {
  switch (kind) {
    case "command":
      return t("palette.section.commands");
    case "space":
      return t("palette.section.spaces");
    case "run":
      return t("palette.section.runs");
  }
}
