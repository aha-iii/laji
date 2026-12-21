// 原生右键菜单：Electron 自身不带，右键可编辑区（composer、搜索框、重命名输入框）时补上
// 系统那套「剪切 / 复制 / 粘贴」；非编辑区但有选中文字时只给「复制」。
// 自己画菜单的地方（文件芯片、终端、Monaco、树）在渲染进程 preventDefault 掉了，不会走到这里。
import { Menu, type BrowserWindow, type MenuItemConstructorOptions } from "electron";

export function attachEditContextMenu(win: BrowserWindow): void {
  win.webContents.on("context-menu", (_event, params) => {
    const template: MenuItemConstructorOptions[] = params.isEditable
      ? [
          { role: "cut", enabled: params.editFlags.canCut },
          { role: "copy", enabled: params.editFlags.canCopy },
          { role: "paste", enabled: params.editFlags.canPaste },
        ]
      : params.selectionText.trim() !== ""
        ? [{ role: "copy" }]
        : [];
    if (template.length === 0) return;
    Menu.buildFromTemplate(template).popup({ window: win });
  });
}
