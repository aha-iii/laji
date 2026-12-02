import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("lajiPet", {
  /** 指针是否压在宠物上；主进程据此开关这块全屏透明窗的真实命中区。 */
  setInteractive: (on: boolean) => ipcRenderer.invoke("pet:set-interactive", on === true),
  /** 主进程轮询到的全局光标位置（屏幕坐标）。 */
  onCursor: (cb: (point: { x: number; y: number }) => void) => {
    ipcRenderer.on("pet:cursor", (_event, point: { x: number; y: number }) => cb(point));
  },
});
