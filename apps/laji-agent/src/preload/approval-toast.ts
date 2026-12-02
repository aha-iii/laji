import { contextBridge, ipcRenderer } from "electron";

import { APPROVAL_TOAST_CHANNELS, type ApprovalToastChoice, type ApprovalToastView } from "../shared/approval-toast";

contextBridge.exposeInMainWorld("lajiApprovalToast", {
  /** 主进程推来「现在该显示哪一条」。 */
  onUpdate: (cb: (view: ApprovalToastView) => void) => {
    ipcRenderer.on(APPROVAL_TOAST_CHANNELS.update, (_event, view: ApprovalToastView) => cb(view));
  },
  /** 三个决策按钮。 */
  decide: (choice: ApprovalToastChoice) => ipcRenderer.send(APPROVAL_TOAST_CHANNELS.decision, choice),
  /** ✕ 只关掉这一条，不拒绝（daemon 侧仍待审批，会话里的卡片还在）。 */
  close: () => ipcRenderer.send(APPROVAL_TOAST_CHANNELS.close),
  /** 跳到会话里那条审批卡。 */
  locate: () => ipcRenderer.send(APPROVAL_TOAST_CHANNELS.locate),
  /** 内容高度回报：窗口按内容长高，不要留白。 */
  resize: (height: number) => ipcRenderer.send(APPROVAL_TOAST_CHANNELS.height, height),
});
