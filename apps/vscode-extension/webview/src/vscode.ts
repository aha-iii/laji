// Thin wrapper over the webview ↔ host bridge (`acquireVsCodeApi`).

import type { HostToWebview, WebviewToHost } from "../../src/shared/messages";
import { decodeHostMessage } from "../../src/shared/messages";

interface VsCodeApi {
  postMessage(msg: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

const api: VsCodeApi = (() => {
  try {
    return acquireVsCodeApi();
  } catch {
    // Allows the bundle to load in a plain browser for layout work; posts are dropped.
    return { postMessage: () => undefined, getState: () => undefined, setState: () => undefined };
  }
})();

export function post(msg: WebviewToHost): void {
  api.postMessage(msg);
}

/** Persisted UI prefs (survives webview reload). */
export interface WebviewPersistedState {
  showFloatToolRail?: boolean;
}

export function readPersistedState(): WebviewPersistedState {
  const raw = api.getState();
  if (raw !== null && typeof raw === "object") return raw as WebviewPersistedState;
  return {};
}

export function writePersistedState(patch: WebviewPersistedState): void {
  api.setState({ ...readPersistedState(), ...patch });
}

export function onHostMessage(handler: (msg: HostToWebview) => void): () => void {
  const listener = (ev: MessageEvent<unknown>) => {
    const msg = decodeHostMessage(ev.data);
    if (msg) handler(msg);
    else post({ type: "log", level: "warn", message: `dropping malformed host message: ${safe(ev.data)}` });
  };
  window.addEventListener("message", listener);
  return () => window.removeEventListener("message", listener);
}

function safe(v: unknown): string {
  try {
    return JSON.stringify(v).slice(0, 200);
  } catch {
    return String(v);
  }
}
