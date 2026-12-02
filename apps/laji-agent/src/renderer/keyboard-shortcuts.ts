// Canonical keyboard shortcut list for Help → Keyboard Shortcuts and menu hints.

import { isMac } from "./bridge";
import type { MessageKey } from "./i18n";

export type KeybindingCategory = "general" | "agent" | "view" | "developer";

export interface KeybindingDef {
  id: string;
  labelKey: MessageKey;
  category: KeybindingCategory;
  /** e.g. mod+k, mod+shift+/, escape */
  chord: string;
  devOnly?: boolean;
  /** Hidden when Agent window has no separate Agent window entry. */
  hideInAgentShell?: boolean;
}

const CATEGORY_KEYS: Record<KeybindingCategory, MessageKey> = {
  general: "help.keybindings.section.general",
  agent: "help.keybindings.section.agent",
  view: "help.keybindings.section.view",
  developer: "help.keybindings.section.developer",
};

export function keybindingCategoryKey(category: KeybindingCategory): MessageKey {
  return CATEGORY_KEYS[category];
}

export const KEYBINDING_CATALOG: KeybindingDef[] = [
  { id: "palette", labelKey: "menu.palette", category: "general", chord: "mod+k" },
  { id: "findInPage", labelKey: "cmd.findInPage", category: "general", chord: "mod+f" },
  { id: "screenshot", labelKey: "cmd.screenshot", category: "general", chord: "mod+alt+s" },
  { id: "keyboardShortcuts", labelKey: "help.keyboardShortcuts.menu", category: "general", chord: "mod+shift+/" },
  { id: "newTask", labelKey: "cmd.newTask", category: "general", chord: "mod+n" },
  { id: "openFolder", labelKey: "menu.file.openFolder", category: "general", chord: "mod+o" },
  { id: "settings", labelKey: "cmd.settings", category: "general", chord: "mod+," },
  { id: "openEditor", labelKey: "cmd.openEditorWindow", category: "general", chord: "mod+shift+e" },
  { id: "openAgent", labelKey: "cmd.openAgentWindow", category: "general", chord: "mod+shift+a", hideInAgentShell: true },
  { id: "usage", labelKey: "cmd.usage", category: "general", chord: "mod+shift+u" },
  { id: "mcp", labelKey: "connectors.title", category: "general", chord: "mod+shift+m" },

  { id: "inlineEdit", labelKey: "cmd.inlineEdit", category: "agent", chord: "mod+shift+k" },
  { id: "cancelRun", labelKey: "help.keybindings.cancelRun", category: "agent", chord: "escape" },
  { id: "composerSend", labelKey: "help.keybindings.composerSend", category: "agent", chord: "enter" },
  { id: "composerNewline", labelKey: "help.keybindings.composerNewline", category: "agent", chord: "shift+enter" },

  { id: "sessionNav", labelKey: "menu.view.sessionList", category: "view", chord: "mod+b" },
  { id: "floatTools", labelKey: "menu.view.floatTools", category: "view", chord: "mod+shift+l", devOnly: true },
  { id: "panel", labelKey: "cmd.togglePanel", category: "view", chord: "mod+j" },

  { id: "reloadUi", labelKey: "menu.dev.reload", category: "developer", chord: "mod+r", devOnly: true },
  { id: "forceReloadUi", labelKey: "menu.dev.forceReload", category: "developer", chord: "mod+shift+r", devOnly: true },
  { id: "devtools", labelKey: "menu.dev.devtools", category: "developer", chord: "f12", devOnly: true },
];

export interface KeybindingListOptions {
  devMode?: boolean;
  /** Agent 主窗口内为 false。 */
  showOpenAgent?: boolean;
}

export function listKeybindings(options: KeybindingListOptions = {}): KeybindingDef[] {
  const { devMode = false, showOpenAgent = true } = options;
  return KEYBINDING_CATALOG.filter((entry) => {
    if (entry.devOnly && !devMode) return false;
    if (entry.hideInAgentShell && !showOpenAgent) return false;
    return true;
  });
}

/** Menu-style accelerator (Ctrl+Shift+/). */
export function formatKeybindingMenu(chord: string): string {
  return formatKeybindingParts(chord, { style: "menu" });
}

/** Dialog key caps (Ctrl Shift /). */
export function formatKeybindingDisplay(chord: string): string {
  return formatKeybindingParts(chord, { style: "display" });
}

function formatKeybindingParts(chord: string, opts: { style: "menu" | "display" }): string {
  const mac = isMac();
  const sep = opts.style === "menu" ? (mac ? "" : "+") : " ";
  const parts = chord.split("+").map((token) => formatToken(token.trim().toLowerCase(), mac, opts.style));
  return parts.join(sep);
}

function formatToken(token: string, mac: boolean, style: "menu" | "display"): string {
  switch (token) {
    case "mod":
      return mac ? (style === "menu" ? "⌘" : "⌘") : "Ctrl";
    case "shift":
      return mac && style === "display" ? "⇧" : "Shift";
    case "alt":
      return mac && style === "display" ? "⌥" : "Alt";
    case "escape":
      return "Esc";
    case "enter":
      return "Enter";
    case "/":
      return "/";
    case ",":
      return mac && style === "menu" ? "," : ",";
    default:
      if (token.length === 1) return token.toUpperCase();
      if (token === "f12") return "F12";
      return token;
  }
}

export function keybindingSearchHaystack(label: string, chord: string): string {
  return `${label} ${formatKeybindingMenu(chord)} ${formatKeybindingDisplay(chord)} ${chord}`.toLowerCase();
}
