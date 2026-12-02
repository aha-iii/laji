// App-wide diff-dialog bus. Kept in its own component-free file (React Fast
// Refresh rejects modules that mix component and value exports) and backed by a
// `window` singleton, so HMR module re-instantiation can never split the
// producers (Git log / push dialog / Commit tool window / session pushes) from
// the single GlobalDiffDialog consumer mounted in App.

export interface DiffDialogFile {
  /** Slash path of the file (header shows basename + gray dir hint). */
  path: string;
  original: string;
  modified: string;
  /** Added file → only the new content exists, so show one pane (IDEA does). */
  added?: boolean;
  /** Header fallback when the pushed diff carries no path (raw previews). */
  title?: string;
}

type DiffDialogPush = (file: DiffDialogFile) => void;

interface DiffDialogBus {
  push: DiffDialogPush | null;
}

function bus(): DiffDialogBus {
  const w = window as unknown as { __ndDiffBus?: DiffDialogBus };
  w.__ndDiffBus ??= { push: null };
  return w.__ndDiffBus;
}

/** Open the app-wide in-place diff dialog from anywhere in the renderer. */
export function openGlobalDiff(file: DiffDialogFile): void {
  bus().push?.(file);
}

/** Register the dialog's opener; returns an unregister function. */
export function registerDiffDialog(push: DiffDialogPush | null): () => void {
  const b = bus();
  b.push = push;
  return () => {
    if (b.push === push) b.push = null;
  };
}
