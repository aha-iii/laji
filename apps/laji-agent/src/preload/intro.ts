import { contextBridge, ipcRenderer } from "electron";

// Startup intro bridge: the renderer decides when the animation is over, the main
// process owns the window (see main/intro-window.ts).
contextBridge.exposeInMainWorld("lajiIntro", {
  finish: (reason: string) => ipcRenderer.send("intro:done", reason),
  reportDuration: (seconds: number) => ipcRenderer.send("intro:duration", seconds),
});
