import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("lajiSplash", {
  retry: () => ipcRenderer.invoke("splash:retry"),
  quit: () => ipcRenderer.invoke("splash:quit"),
});
