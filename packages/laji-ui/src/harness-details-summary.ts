import type { MouseEvent as ReactMouseEvent } from "react";

/** Clicks on harness controls inside `<summary>` must not toggle `<details>`. */
export function suppressDetailsToggleOnHarnessControl(e: ReactMouseEvent<HTMLElement>): void {
  const el = e.target as Element | null;
  if (!el?.closest) return;
  if (
    el.closest(".harness-stream-meta-wrap") ||
    el.closest(".harness-stream-link") ||
    el.closest(".harness-stream-path") ||
    el.closest(".harness-stream-name-btn") ||
    el.closest(".write-harness-action")
  ) {
    // Block `<details>` toggle only; do not stopPropagation — children must receive click.
    e.preventDefault();
  }
}
