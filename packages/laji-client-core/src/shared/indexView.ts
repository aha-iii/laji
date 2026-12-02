// Pure rendering of `IndexStatus` for the status bar item (no VS Code API, unit-tested).

import type { IndexStatusResponseProto } from "./protocol";

export type IndexView =
  | { kind: "hidden" }
  | { kind: "disabled" }
  | { kind: "unsupported" }
  | { kind: "error"; detail: string }
  | { kind: "status"; status: IndexStatusResponseProto };

const THOUSAND = 1_000;

export function renderIndexView(v: Exclude<IndexView, { kind: "hidden" }>): { text: string; tooltip: string } {
  switch (v.kind) {
    case "disabled":
      return { text: "$(database) index off", tooltip: "**Nerve code index** — disabled (`[index].enabled = false` or index db unavailable)" };
    case "unsupported":
      return { text: "$(database) index n/a", tooltip: "**Nerve code index** — this daemon does not implement `IndexStatus`" };
    case "error":
      return { text: "$(database) index ?", tooltip: `**Nerve code index** — status unavailable\n\n${v.detail}` };
    case "status": {
      const s = v.status;
      const counts = `${formatCount(s.file_count)} files · ${formatCount(s.symbol_count)} symbols`;
      if (s.indexing) {
        const progress = s.progress_total > 0 ? ` ${s.progress_done}/${s.progress_total}` : "";
        return {
          text: `$(sync~spin) index${progress}`,
          tooltip: `**Nerve code index** — indexing${progress}\n\n${counts}\n\nClick to rebuild from scratch.`,
        };
      }
      if (!s.indexed) {
        return {
          text: "$(database) index pending",
          tooltip: "**Nerve code index** — not built yet (the first run builds it in the background)\n\nClick to build now.",
        };
      }
      const truncated = s.truncated ? "\n\n⚠ file limit reached (`[index].max_files`); the index is incomplete" : "";
      const lastMs = Number(s.last_indexed_ms);
      const last = lastMs > 0 ? `\n\nlast indexed ${new Date(lastMs).toLocaleString()} in ${formatDuration(s.last_duration_ms)}` : "";
      const embeddings = s.embedding_count > 0 ? ` · ${formatCount(s.embedding_count)} vectors` : "";
      return {
        text: `$(database) ${formatCount(s.file_count)}f ${formatCount(s.symbol_count)}s${s.truncated ? " ⚠" : ""}`,
        tooltip: `**Nerve code index** — ready\n\n${counts} · ${formatCount(s.chunk_count)} chunks${embeddings}${last}${truncated}\n\nClick to rebuild.`,
      };
    }
  }
}

export function formatCount(n: number): string {
  return n >= THOUSAND ? `${(n / THOUSAND).toFixed(1)}k` : String(n);
}

export function formatDuration(ms: number): string {
  return ms >= THOUSAND ? `${(ms / THOUSAND).toFixed(1)} s` : `${ms} ms`;
}
