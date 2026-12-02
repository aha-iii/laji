// The only "busy" affordance the git panels keep.
//
// A text placeholder ("加载中…") is what made the drawer feel cut in two: the words
// occupy the rows' place, then get replaced by rows, so the eye registers a swap.
// A 2 px indeterminate line pinned to the top edge occupies nothing, never shifts
// the list, and disappears at exactly the moment the first row is painted.

import { useT } from "../i18n";

export function LoadBar({ active }: { active: boolean }) {
  const t = useT();
  if (!active) return null;
  // Screen readers still get a label; sighted users get the line only.
  return <span className="nd-load-bar" role="status" aria-label={t("sidebar.tasks.loading")} />;
}
