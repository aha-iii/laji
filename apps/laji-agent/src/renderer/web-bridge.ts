// Browser stand-in for the Electron preload. When `window.nerve` is absent, this
// talks to the desktop host's loopback bridge (see `web-bridge-server.ts`).

import { decodeHostMessage } from "@laji/client-core/shared/messages";
import type { HostToWebview, WebviewToHost } from "@laji/client-core/shared/messages";

import type { NerveBridge } from "../preload/api";
import type { DesktopEvent, InvokeMethod, InvokeParams, InvokeResponse, InvokeResult, PlatformName } from "../shared/desktop-messages";
import { decodeDesktopEvent } from "../shared/desktop-messages";
import type { WebBridgeMeta } from "../shared/web-bridge";
import { WEB_BRIDGE_ORIGIN } from "../shared/web-bridge";
import { applyBrowserDevScale, computeBrowserDevZoom } from "./browser-boot";

const READY_MS = 8_000;
const PENDING_MAX = 64;

/** Install the loopback bridge when this page is not inside the Electron window. */
export function installBrowserBridge(): void {
  if (window.nerve) return;

  const sessionHandlers = new Set<(msg: HostToWebview) => void>();
  const desktopHandlers = new Set<(ev: DesktopEvent) => void>();
  const pendingSession: HostToWebview[] = [];
  const pendingDesktop: DesktopEvent[] = [];
  let events: EventSource | null = null;
  let ready: Promise<WebBridgeMeta> | null = null;

  const whenReady = (): Promise<WebBridgeMeta> => {
    if (!ready) {
      ready = waitForBridgeMeta().catch((err: unknown) => {
        ready = null;
        throw err;
      });
    }
    return ready;
  };

  const deliverSession = (raw: unknown): void => {
    const msg = decodeHostMessage(raw);
    if (!msg) return;
    if (sessionHandlers.size === 0) {
      pendingSession.push(msg);
      if (pendingSession.length > PENDING_MAX) pendingSession.shift();
      return;
    }
    for (const handler of sessionHandlers) handler(msg);
  };

  const deliverDesktop = (raw: unknown): void => {
    const ev = decodeDesktopEvent(raw);
    if (!ev) return;
    if (desktopHandlers.size === 0) {
      pendingDesktop.push(ev);
      if (pendingDesktop.length > PENDING_MAX) pendingDesktop.shift();
      return;
    }
    for (const handler of desktopHandlers) handler(ev);
  };

  const startEvents = (): void => {
    if (events) return;
    const source = new EventSource(`${WEB_BRIDGE_ORIGIN}/events`);
    events = source;
    source.addEventListener("session", (ev) => {
      deliverSession(parseEventData(ev));
    });
    source.addEventListener("desktop", (ev) => {
      deliverDesktop(parseEventData(ev));
    });
  };

  const bridge: NerveBridge = {
    platform: browserPlatform(),
    // A browser File carries no trusted local filesystem path.
    getPathForFile: () => "",
    async invoke<M extends InvokeMethod>(method: M, params: InvokeParams<M>): Promise<InvokeResult<M>> {
      bridge.platform = (await whenReady()).platform;
      startEvents();
      const res = await fetch(`${WEB_BRIDGE_ORIGIN}/invoke`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method, params }),
      });
      if (!res.ok) throw new Error(`desktop bridge invoke failed (${res.status})`);
      const body = (await res.json()) as InvokeResponse<InvokeResult<M>>;
      if (!body.ok) throw new Error(body.error);
      return body.result;
    },
    onDesktopEvent(handler: (ev: DesktopEvent) => void): () => void {
      desktopHandlers.add(handler);
      for (const ev of pendingDesktop) handler(ev);
      pendingDesktop.length = 0;
      return () => {
        desktopHandlers.delete(handler);
      };
    },
    postSession(msg: WebviewToHost): void {
      void whenReady()
        .then(() => {
          startEvents();
          return fetch(`${WEB_BRIDGE_ORIGIN}/session`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(msg),
          });
        })
        .catch((err: unknown) => {
          console.warn("[nerve] session post failed", err);
        });
    },
    onSessionEvent(handler: (msg: HostToWebview) => void): () => void {
      sessionHandlers.add(handler);
      for (const msg of pendingSession) handler(msg);
      pendingSession.length = 0;
      return () => {
        sessionHandlers.delete(handler);
      };
    },
  };

  void whenReady()
    .then((meta) => {
      if (window.nerve) return;
      bridge.platform = meta.platform;
      applyBrowserDevScale(computeBrowserDevZoom(meta));
      startEvents();
      window.nerve = bridge;
    })
    .catch((err: unknown) => {
      console.warn("[nerve] browser bridge unavailable", err);
    });
}

function parseEventData(ev: Event): unknown {
  if (!(ev instanceof MessageEvent)) return null;
  try {
    return JSON.parse(String(ev.data)) as unknown;
  } catch {
    return null;
  }
}

function browserPlatform(): PlatformName {
  const p = navigator.platform || "";
  if (/Mac/i.test(p)) return "darwin";
  if (/Win/i.test(p)) return "win32";
  return "linux";
}

function parseBridgeMeta(raw: unknown): WebBridgeMeta | null {
  if (raw === null || typeof raw !== "object") return null;
  const { platform, displayScale, rendererZoom } = raw as {
    platform?: unknown;
    displayScale?: unknown;
    rendererZoom?: unknown;
  };
  if (typeof platform !== "string" || platform === "") return null;
  const ds = typeof displayScale === "number" && Number.isFinite(displayScale) ? displayScale : 1;
  const rz = typeof rendererZoom === "number" && Number.isFinite(rendererZoom) ? rendererZoom : 1;
  return { platform: platform as PlatformName, displayScale: ds, rendererZoom: rz };
}

function waitForBridgeMeta(): Promise<WebBridgeMeta> {
  const started = Date.now();
  const attempt = async (): Promise<WebBridgeMeta> => {
    try {
      const res = await fetch(`${WEB_BRIDGE_ORIGIN}/meta`, { cache: "no-store" });
      if (res.ok) {
        const meta = parseBridgeMeta(await res.json());
        if (meta) return meta;
      }
    } catch {
      /* desktop host still starting */
    }
    if (Date.now() - started >= READY_MS) {
      throw new Error("desktop bridge unavailable: the Laji desktop window must be running");
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    return attempt();
  };
  return attempt();
}
