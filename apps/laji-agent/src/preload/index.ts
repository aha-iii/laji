// Preload (sandboxed): the only code with access to `ipcRenderer`. Exposes a
// narrow, typed bridge on `window.nerve`; the renderer never sees Node, Electron
// or gRPC objects. Incoming events are decoded before reaching renderer handlers.

import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { IpcRendererEvent } from "electron";

import { decodeHostMessage } from "@laji/client-core/shared/messages";
import type { HostToWebview, WebviewToHost } from "@laji/client-core/shared/messages";

import type { DesktopEvent, InvokeMethod, InvokeParams, InvokeRequest, InvokeResponse, InvokeResult, PlatformName } from "../shared/desktop-messages";
import { IPC_CHANNELS, decodeDesktopEvent } from "../shared/desktop-messages";
import type { NerveBridge } from "./api";

const bridge: NerveBridge = {
  async invoke<M extends InvokeMethod>(method: M, params: InvokeParams<M>): Promise<InvokeResult<M>> {
    const req: InvokeRequest<M> = { method, params };
    const res = (await ipcRenderer.invoke(IPC_CHANNELS.invoke, req)) as InvokeResponse<InvokeResult<M>>;
    if (!res.ok) throw new Error(res.error);
    return res.result;
  },
  onDesktopEvent(handler: (ev: DesktopEvent) => void): () => void {
    const listener = (_e: IpcRendererEvent, raw: unknown) => {
      const ev = decodeDesktopEvent(raw);
      if (ev) handler(ev);
    };
    ipcRenderer.on(IPC_CHANNELS.desktopEvent, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.desktopEvent, listener);
  },
  postSession(msg: WebviewToHost): void {
    ipcRenderer.send(IPC_CHANNELS.sessionPost, msg);
  },
  onSessionEvent(handler: (msg: HostToWebview) => void): () => void {
    const listener = (_e: IpcRendererEvent, raw: unknown) => {
      const msg = decodeHostMessage(raw);
      if (msg) handler(msg);
    };
    ipcRenderer.on(IPC_CHANNELS.sessionEvent, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.sessionEvent, listener);
  },
  platform: process.platform as PlatformName,
  /** Absolute path of a file dropped from the OS; Electron 32+ removed `File.path`. */
  getPathForFile(file: File): string {
    return webUtils.getPathForFile(file);
  },
};

contextBridge.exposeInMainWorld("nerve", bridge);
