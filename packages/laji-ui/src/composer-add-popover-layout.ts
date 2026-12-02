/** Bounds for composer “+” popovers (Agent sidebar / narrow chat column). */
export function composerAddPopoverBoundary(anchor: HTMLElement): HTMLElement {
  return (
    anchor.closest(".composer-box") ??
    anchor.closest(".composer") ??
    anchor.closest(".chat-column") ??
    anchor
  );
}

export function layoutComposerAddPopoverRoot(
  root: HTMLElement,
  anchor: HTMLElement,
  pad = 8,
): void {
  const boundary = composerAddPopoverBoundary(anchor);
  const boundaryRect = boundary.getBoundingClientRect();
  const anchorRect = anchor.getBoundingClientRect();

  const maxWidth = Math.max(200, Math.floor(boundaryRect.width - pad * 2));
  // Duo layout (root menu + side flyout) needs roughly double the single-menu width.
  const duo = root.classList.contains("duo");
  const desired = duo ? 600 : 320;
  const menuWidth = Math.min(desired, maxWidth);
  // Below ~560px the fixed-width side menu would crush the flyout; stack them instead.
  const narrow = duo && maxWidth < 560;
  root.classList.toggle("narrow", narrow);

  root.style.width = `${menuWidth}px`;
  root.style.maxWidth = `${menuWidth}px`;

  // Bottom-anchor the whole popover just above the composer: the left menu
  // stays pinned low (never drifts up), while a duo side flyout may grow
  // upward beyond the menu top. Anchoring on the menu height alone would let
  // a tall flyout push the menu up; anchoring on the root height would push
  // everything to the viewport top. Bottom edge is the stable reference.
  const bottomLimit = anchorRect.top - pad;
  const viewPad = pad;

  // Duo: let the side flyout use everything between the viewport top and the
  // composer; it scrolls internally instead of moving the menu. Narrow mode
  // stacks the flyout below the menu, so the menu height comes off the budget.
  const flyout = root.querySelector<HTMLElement>(".composer-add-flyout");
  if (flyout) {
    const menuEl = root.querySelector<HTMLElement>(".composer-add-menu");
    const reserved = narrow && menuEl ? menuEl.offsetHeight + 8 : 0;
    const available = Math.floor(bottomLimit - viewPad - reserved);
    flyout.style.maxHeight = `${Math.max(120, available)}px`;
  }

  let left = boundaryRect.left + pad;
  const rootHeight = root.offsetHeight;
  let top = bottomLimit - rootHeight;

  if (left + menuWidth > boundaryRect.right - pad) {
    left = Math.max(boundaryRect.left + pad, boundaryRect.right - pad - menuWidth);
  }
  if (left < boundaryRect.left + pad) left = boundaryRect.left + pad;

  if (top < viewPad) {
    // Doesn't fit above the composer; fall back to below the anchor.
    top = anchorRect.bottom + pad;
    if (top + rootHeight > window.innerHeight - viewPad) {
      top = Math.max(viewPad, window.innerHeight - rootHeight - viewPad);
    }
  }

  root.style.left = `${left}px`;
  root.style.top = `${top}px`;
}
