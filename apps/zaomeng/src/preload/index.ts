// Preload (sandboxed): the only code with access to `ipcRenderer`. Exposes a
// narrow, typed bridge on `window.nerve`; the renderer never sees Node,
// Electron or gRPC objects.

import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";

import type { DesktopEvent, InvokeMethod, InvokeParams, InvokeRequest, InvokeResponse, InvokeResult, PlatformName } from "../shared/desktop-messages";
import { IPC_CHANNELS } from "../shared/desktop-messages";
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
      const ev = raw as DesktopEvent;
      if (ev) handler(ev);
    };
    ipcRenderer.on(IPC_CHANNELS.desktopEvent, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.desktopEvent, listener);
  },
  platform: process.platform as PlatformName,
};

contextBridge.exposeInMainWorld("nerve", bridge);
