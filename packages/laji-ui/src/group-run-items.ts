import type { AssistantItem, FilesChangedItem, ReasoningItem, RunItem, ToolItem } from "@laji/client-core/shared/model";

export type WorkPhaseSegment =
  | { kind: "reasoning"; item: ReasoningItem }
  | { kind: "tool"; item: ToolItem }
  | { kind: "assistant"; item: AssistantItem }
  /** Mid-run write checkpoint; kept inside the work phase instead of splitting the timeline. */
  | { kind: "files-changed"; item: FilesChangedItem };

export type RenderUnit =
  | { kind: "work-phase"; id: string; segments: WorkPhaseSegment[] }
  | { kind: "item"; item: RunItem };

/** Last assistant block in a run is treated as the final answer; earlier ones stay in the work phase. */
export function lastAssistantId(items: RunItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === "assistant") return it.id;
  }
  return null;
}

/** Merge reasoning, tool steps and interim assistant prose into one collapsible work-phase unit. */
export function groupRunItems(items: RunItem[]): RenderUnit[] {
  const finalId = lastAssistantId(items);
  const units: RenderUnit[] = [];
  let segments: WorkPhaseSegment[] = [];

  const flush = () => {
    if (segments.length === 0) return;
    units.push({ kind: "work-phase", id: segments[0]!.item.id, segments: [...segments] });
    segments = [];
  };

  for (const item of items) {
    if (item.kind === "reasoning") {
      segments.push({ kind: "reasoning", item });
    } else if (item.kind === "tool") {
      segments.push({ kind: "tool", item });
    } else if (item.kind === "assistant" && item.id !== finalId) {
      segments.push({ kind: "assistant", item });
    } else if (item.kind === "filesChanged") {
      segments.push({ kind: "files-changed", item });
    } else {
      flush();
      units.push({ kind: "item", item });
    }
  }
  flush();
  return units;
}
