import { useLayoutEffect, useRef, useState, type RefObject } from "react";

interface Options {
  /** Element living inside the composer toolbar (picker root / trigger button). */
  rootRef: RefObject<HTMLElement | null>;
  /** The label span that should collapse to logo-only. */
  labelRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  /** Label text — re-measure when it changes. */
  label: string;
}

const EXPAND_SLACK_PX = 12;

/**
 * Toolbar label adaptation: show the full label whenever it fits; when the
 * composer toolbar genuinely overflows (browser `scrollWidth > clientWidth`
 * on `.toolbar-controls` — the flexible part of the row), collapse straight
 * to logo-only instead of ellipsizing down to a single character. Expands
 * again once the toolbar has enough slack for the full label (+ hysteresis).
 *
 * Overflow of `.toolbar-controls` is the shared signal for every adaptive
 * picker in the row (sandbox / mode / model): `.toolbar-controls` is the
 * flex:1 part, so its overflow is what shrinks when any label elsewhere
 * (including the model picker in `.composer-toolbar-send`) yields space.
 */
export function useAdaptiveToolbarLabel({ rootRef, labelRef, enabled, label }: Options): boolean {
  const [collapsed, setCollapsed] = useState(false);
  const collapsedRef = useRef(false);
  const naturalRef = useRef(0);

  useLayoutEffect(() => {
    if (!enabled) return;
    const root = rootRef.current;
    const labelEl = labelRef.current;
    if (!root || !labelEl) return;
    const row = root.closest(".composer-toolbar");
    const toolbar = (row?.querySelector(".toolbar-controls") as HTMLElement | null) ?? root.closest(".toolbar-controls");
    if (!toolbar) return;

    const toolbarOverflow = () => (toolbar as HTMLElement).scrollWidth - (toolbar as HTMLElement).clientWidth > 1;

    const toolbarFreePx = () => {
      const bar = toolbar as HTMLElement;
      const cs = getComputedStyle(bar);
      const kids = Array.from(bar.children) as HTMLElement[];
      let sum = 0;
      for (const kid of kids) {
        const kcs = getComputedStyle(kid);
        sum += kid.offsetWidth + (parseFloat(kcs.marginLeft) || 0) + (parseFloat(kcs.marginRight) || 0);
      }
      const gap = parseFloat(cs.columnGap) || 0;
      return (
        bar.clientWidth -
        (parseFloat(cs.paddingLeft) || 0) -
        (parseFloat(cs.paddingRight) || 0) -
        sum -
        gap * Math.max(0, kids.length - 1)
      );
    };

    const expand = () => {
      // Several adaptive pickers may watch the same toolbar; a random short
      // delay + re-check breaks the symmetry so they expand one at a time
      // instead of oscillating between all-collapsed and all-expanded.
      window.setTimeout(() => {
        if (collapsedRef.current && toolbarFreePx() > naturalRef.current + EXPAND_SLACK_PX) {
          collapsedRef.current = false;
          setCollapsed(false);
        }
      }, 30 + Math.random() * 90);
    };

    const check = () => {
      if (!collapsedRef.current) {
        // Label is never flex-squeezed (wrapper is flex:none), so offsetWidth
        // is the full natural text width.
        naturalRef.current = labelEl.offsetWidth;
        if (naturalRef.current > 0 && toolbarOverflow()) {
          collapsedRef.current = true;
          setCollapsed(true);
        }
      } else if (toolbarFreePx() > naturalRef.current + EXPAND_SLACK_PX) {
        expand();
      }
    };

    check();
    const ro = new ResizeObserver(check);
    ro.observe(toolbar);
    ro.observe(root);
    for (const kid of Array.from(toolbar.children)) ro.observe(kid);
    // Icons appear/disappear via the `hidden` attribute and badges change text —
    // neither resizes the toolbar itself; watch attribute/childList mutations too.
    const mo = new MutationObserver(check);
    mo.observe(toolbar, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "class"] });
    window.addEventListener("resize", check);
    return () => {
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener("resize", check);
    };
  }, [enabled, label, rootRef, labelRef]);

  return collapsed;
}
