// Preload for the screenshot overlay. The page never sees ipcRenderer.

import { contextBridge, ipcRenderer } from "electron";

import type { SnipSession } from "../shared/snip";

interface SnipScrollResult {
  ok: boolean;
  reason: string;
  /** Stitched image size in pixels, present when ok. */
  width?: number;
  height?: number;
}

contextBridge.exposeInMainWorld("lajiSnip", {
  load: (): Promise<SnipSession | null> => ipcRenderer.invoke("laji-snip:load") as Promise<SnipSession | null>,
  scroll: (region: { x: number; y: number; w: number; h: number }): Promise<SnipScrollResult> =>
    ipcRenderer.invoke("laji-snip:scroll", region) as Promise<SnipScrollResult>,
  /** Forward the user's own wheel into the selected window (the overlay is on top of it). */
  setMousePassThrough: (passThrough: boolean): Promise<boolean> =>
    ipcRenderer.invoke("laji-snip:mouse-pass", passThrough) as Promise<boolean>,
  /** Ask the running scrolling capture to stop and keep what it has. */
  scrollStop: (): Promise<boolean> => ipcRenderer.invoke("laji-snip:scroll-stop") as Promise<boolean>,
  /** Copy the finished scrolling capture to the clipboard and close the overlay. */
  scrollFinish: (): Promise<boolean> => ipcRenderer.invoke("laji-snip:scroll-finish") as Promise<boolean>,
  /** Save the finished scrolling capture to a file, keeping the overlay open. */
  scrollDownload: (): Promise<boolean> =>
    ipcRenderer.invoke("laji-snip:scroll-download") as Promise<boolean>,
  /** Fresh pixels of the screen, captured with the overlay excluded, for the next export. */
  refresh: (): Promise<string | null> => ipcRenderer.invoke("laji-snip:refresh") as Promise<string | null>,
  copy: (pngBase64: string): Promise<boolean> => ipcRenderer.invoke("laji-snip:copy", pngBase64) as Promise<boolean>,
  download: (pngBase64: string): Promise<boolean> =>
    ipcRenderer.invoke("laji-snip:download", pngBase64) as Promise<boolean>,
  finish: (pngBase64: string): Promise<boolean> =>
    ipcRenderer.invoke("laji-snip:finish", pngBase64) as Promise<boolean>,
  cancel: (): Promise<boolean> => ipcRenderer.invoke("laji-snip:cancel") as Promise<boolean>,
});
