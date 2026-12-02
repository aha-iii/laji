// Floating notifications window (IDEA: Notifications tool window → View Mode → Window).
//
// It lives beside `notify.ts` because two components touch it: the centre's ⋮ menu
// opens it, the window component renders it. Same renderer and same store as the
// right panel, so there is one history and no cross-window sync to keep.
import { useSyncExternalStore } from "react";

export type NotifyWindowState = {
  open: boolean;
  /** Last dragged position; null until the user moves it. */
  x: number | null;
  y: number | null;
};

let state: NotifyWindowState = { open: false, x: null, y: null };
const listeners = new Set<() => void>();

function set(next: Partial<NotifyWindowState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

export function openNotificationsWindow(): void {
  set({ open: true });
}

export function closeNotificationsWindow(): void {
  set({ open: false });
}

export function moveNotificationsWindow(x: number, y: number): void {
  set({ x, y });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useNotifyWindow(): NotifyWindowState {
  return useSyncExternalStore(subscribe, () => state, () => state);
}
