import { useEffect } from "react";

import { installPreciseDragSelect } from "../precise-drag-select";

/** Kept so callers stay wired. Drag-select is the browser's, not a caret override. */
export function usePreciseDragSelect(): void {
  useEffect(() => installPreciseDragSelect(document), []);
}
