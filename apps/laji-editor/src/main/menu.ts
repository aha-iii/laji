// Application menu. Accelerators are the same as the renderer's keyboard
// shortcuts; the menu relays them as `command` events so both paths run the same
// renderer code. The menu bar is auto-hidden (Alt shows it on Windows/Linux).
// Rebuilt when the UI locale changes (labels come from the caller).

import { Menu, app } from "electron";
import type { MenuItemConstructorOptions } from "electron";

import type { DesktopCommand } from "../shared/desktop-messages";

export interface MenuLabels {
  file: string;
  newTask: string;
  palette: string;
  usage: string;
  mcp: string;
  wizard: string;
  settings: string;
  quit: string;
  view: string;
  toggleSidebar: string;
  togglePanel: string;
  help: string;
  openLogs: string;
}

export function installMenu(send: (command: DesktopCommand) => void, openLogs: () => void, quit: () => void, l: MenuLabels): void {
  const isMac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: "appMenu" as const }] : []),
    {
      label: l.file,
      submenu: [
        { label: l.newTask, accelerator: "CmdOrCtrl+N", click: () => send("newTask") },
        { label: l.palette, accelerator: "CmdOrCtrl+K", click: () => send("palette") },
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
    { role: "editMenu" },
    {
      label: l.view,
      submenu: [
        { label: l.toggleSidebar, accelerator: "CmdOrCtrl+B", click: () => send("toggleSidebar") },
        { label: l.togglePanel, accelerator: "CmdOrCtrl+J", click: () => send("togglePanel") },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
        { role: "toggleDevTools" },
      ],
    },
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
