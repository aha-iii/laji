// Standalone shell stub for the host Agent `Sidebar`. The studio sidebar only
// borrows the `runs` element type from it; the full workspace sidebar lives in the
// host app and is not bundled into the standalone client.
import type { RunListEntry } from "@laji/client-core/shared/run-list";

export interface SidebarProps {
  runs?: RunListEntry[] | null;
  activeRunId?: string | null;
  onOpenRun: (run: RunListEntry) => void;
  onStudioModel?: (...args: unknown[]) => void;
  activeModelId?: string | null;
}

export function Sidebar(_props: SidebarProps): null {
  return null;
}
