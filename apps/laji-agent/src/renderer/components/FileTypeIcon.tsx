// Explorer / editor-tab file icons: the same glyphs and colours VS Code's Seti
// theme ships (see THIRD-PARTY-NOTICES.md). Rendered as webfont spans instead of
// the inline-SVG `Icon` set because there are ~160 distinct glyphs.
//
// The tree can mount hundreds of these, so the theme lives in one shared store
// with a single MutationObserver on `<html data-theme>` rather than one per icon.
import { useSyncExternalStore } from "react";

import { setiIconFor, type DocTheme } from "../file-icons";

const listeners = new Set<() => void>();
let current: DocTheme | null = null;
let observer: MutationObserver | null = null;

function readTheme(): DocTheme {
  return typeof document !== "undefined" && document.documentElement.dataset.theme === "light"
    ? "light"
    : "dark";
}

function ensureObserver(): void {
  if (observer !== null || typeof document === "undefined") return;
  current = readTheme();
  observer = new MutationObserver(() => {
    const next = readTheme();
    if (next === current) return;
    current = next;
    for (const listener of listeners) listener();
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
}

function subscribe(listener: () => void): () => void {
  ensureObserver();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): DocTheme {
  if (current === null) ensureObserver();
  return current ?? "dark";
}

export function useDocTheme(): DocTheme {
  return useSyncExternalStore(subscribe, getSnapshot, () => "dark");
}

export function FileTypeIcon({ path, size = 15 }: { path: string; size?: number }) {
  const theme = useDocTheme();
  const icon = setiIconFor(path, theme);
  if (icon === null) return null;
  return (
    <span className="seti-ico" aria-hidden style={{ fontSize: size, color: icon[1] === "" ? undefined : icon[1] }}>
      {icon[0]}
    </span>
  );
}
