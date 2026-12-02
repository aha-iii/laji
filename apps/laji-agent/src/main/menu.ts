// Application menu. Accelerators are the same as the renderer's keyboard
// shortcuts; the menu relays them as `command` events so both paths run the same
// renderer code. The menu bar is auto-hidden (Alt shows it on Windows/Linux).
// Rebuilt when the UI locale changes (labels come from the caller).

import { BrowserWindow, Menu, app } from "electron";
import type { MenuItemConstructorOptions } from "electron";

import type { DesktopCommand } from "../shared/desktop-messages";

export interface MenuLabels {
  file: string;
  newTask: string;
  palette: string;
  findInPage: string;
  openEditorWindow: string;
  openAgentWindow: string;
  usage: string;
  mcp: string;
  wizard: string;
  settings: string;
  quit: string;
  view: string;
  toggleSidebar: string;
  toggleFloatToolRail: string;
  togglePanel: string;
  developer: string;
  reloadUi: string;
  forceReloadUi: string;
  toggleDevTools: string;
  help: string;
  openLogs: string;
  screenshot: string;
}

export interface MenuDevActions {
  reload(hard: boolean): void;
  toggleDevTools(): void;
  openLogs(): void;
}

export function installMenu(
  send: (command: DesktopCommand) => void,
  openLogs: () => void,
  quit: () => void,
  l: MenuLabels,
  dev?: MenuDevActions | null,
  onScreenshot?: () => void,
): void {
  const isMac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: "appMenu" as const }] : []),
    {
      label: l.file,
      submenu: [
        { label: l.newTask, accelerator: "CmdOrCtrl+N", click: () => send("newTask") },
        { label: l.palette, accelerator: "CmdOrCtrl+K", click: () => send("palette") },
        { label: l.findInPage, accelerator: "CmdOrCtrl+F", click: () => send("findInPage") },
        { label: l.screenshot, click: () => onScreenshot?.() },
        { label: l.openEditorWindow, accelerator: "CmdOrCtrl+Shift+E", click: () => send("openEditor") },
        { label: l.openAgentWindow, accelerator: "CmdOrCtrl+Shift+A", click: () => send("openAgent") },
        { type: "separator" },
        { label: l.usage, accelerator: "CmdOrCtrl+Shift+U", click: () => send("usage") },
        { label: l.mcp, accelerator: "CmdOrCtrl+Shift+M", click: () => send("mcp") },
        { label: l.wizard, click: () => send("wizard") },
        { label: l.settings, accelerator: "CmdOrCtrl+,", click: () => send("settings") },
        { type: "separator" },
        // Explicit quit bypasses minimise-to-tray (a plain window close only hides the window then).
        isMac ? { role: "close" } : { label: l.quit, accelerator: "CmdOrCtrl+Q", click: quit },
      ],
    },
    {
      // Default selectAll calls webContents.selectAll() and selects the whole window.
      // The accelerator is not registered so Ctrl/Cmd+A reaches the focused field;
      // the menu item uses the same scoped helper as the renderer.
      role: "editMenu",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "delete" },
        { type: "separator" },
        {
          role: "selectAll",
          registerAccelerator: false,
          click: (_item, browserWindow) => {
            const win =
              browserWindow instanceof BrowserWindow
                ? browserWindow
                : BrowserWindow.getFocusedWindow();
            if (!win) return;
            // The scoped helper returns true only when it selected a chat text
            // block. Fall back to the window-wide select-all so the menu item is
            // never a silent no-op when the caret is not inside a whitelisted block.
            void win.webContents
              .executeJavaScript("globalThis.__lajiSelectAllScoped?.() === true")
              .then((handled: unknown) => {
                if (handled !== true) win.webContents.selectAll();
              })
              .catch(() => win.webContents.selectAll());
          },
        },
      ],
    },
    {
      label: l.view,
      submenu: [
        { label: l.toggleSidebar, accelerator: "CmdOrCtrl+B", click: () => send("toggleSidebar") },
        { label: l.toggleFloatToolRail, accelerator: "CmdOrCtrl+Shift+L", click: () => send("toggleFloatToolRail") },
        { label: l.togglePanel, accelerator: "CmdOrCtrl+J", click: () => send("togglePanel") },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    ...(dev
      ? ([
          {
            label: l.developer,
            submenu: [
              { label: l.reloadUi, accelerator: "CmdOrCtrl+R", click: () => dev.reload(false) },
              { label: l.forceReloadUi, accelerator: "CmdOrCtrl+Shift+R", click: () => dev.reload(true) },
              { type: "separator" },
              { label: l.toggleDevTools, accelerator: "F12", click: () => dev.toggleDevTools() },
              { label: l.openLogs, click: () => dev.openLogs() },
            ],
          },
        ] satisfies MenuItemConstructorOptions[])
      : []),
    {
      label: l.help,
      role: "help",
      submenu: [
        { label: l.openLogs, click: openLogs },
        { label: `Laji ${app.getVersion()}`, enabled: false },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
