// Globals VS Code declares in src/typings/*.d.ts (not shipped with vs/base).
// Kept minimal: only what the ported subset actually references.

/** VS Code's build injects these on globalThis (src/vs/nls.ts, base/common/network.ts). */
declare var _VSCODE_FILE_ROOT: string | undefined;
declare var _VSCODE_NLS_MESSAGES: string[];
declare var _VSCODE_NLS_LANGUAGE: string | undefined;

/** Ambient timer handle: number in the DOM, opaque in Node. */
declare type Timeout = number;

/** VS Code's alias for PromiseLike, used by AsyncIterable/Deferred helpers. */
declare type Thenable<T> = PromiseLike<T>;

interface HTMLElement {
  /** Chromium-only, newer than the bundled lib.dom. */
  editContext?: {
    text: string;
    selectionStart: number;
    selectionEnd: number;
    updateText(rangeStart: number, rangeEnd: number, text: string): void;
  };
  /** Chromium-only, newer than the bundled lib.dom. */
  webkitRequestFullscreen(options?: { navigationUI?: string }): Promise<void>;
}
