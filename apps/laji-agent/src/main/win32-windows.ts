// Top-level visible windows via Win32. Used to pre-select the foreground window
// and to retarget a click on the frozen screenshot. Coordinates are physical pixels.

import type { PxRect } from "../shared/snip-geometry";

export interface ListedWindow {
  title: string;
  rect: PxRect;
  foreground: boolean;
  /** Native handle, so callers can target the window later (physical coordinates elsewhere). */
  hwnd: number;
}

const MIN_EDGE = 48;
const MAX_WINDOWS = 48;
const DWMWA_EXTENDED_FRAME_BOUNDS = 9;

interface KoffiLib {
  func(signature: string): (...args: unknown[]) => unknown;
}

/** koffi does not export `IKoffiCType`, so derive it from a declaration's return type. */
type KoffiCType = ReturnType<typeof import("koffi").struct>;

interface Win32Ffi {
  koffi: typeof import("koffi");
  enumProcPtr: KoffiCType;
  enumWindows: (callback: unknown, lParam: number) => unknown;
  isWindowVisible: (hwnd: unknown) => unknown;
  getWindowRect: (hwnd: unknown, rect: Partial<PxRect>) => unknown;
  getForegroundWindow: () => unknown;
  getWindowTextW: (hwnd: unknown, buffer: Uint16Array, maxCount: number) => unknown;
  dwmGetWindowAttribute: (
    hwnd: unknown,
    attribute: number,
    rect: Partial<PxRect>,
    size: number,
  ) => unknown;
}

/**
 * Declared once per process. koffi keeps a single global registry for *named*
 * types and throws `Duplicate type name '<name>'` when the same name is declared
 * twice, so these must never be re-created inside a per-call helper: doing so made
 * every window enumeration after the first fail (the error was swallowed and an
 * empty list returned), silently disabling window snapping in the screenshot tool.
 */
let ffi: Win32Ffi | null | undefined;

/** Visible top-level windows, topmost first. Empty when not Windows or koffi is missing. */
export function listTopLevelWindows(log?: { warn(m: string): void }): ListedWindow[] {
  if (process.platform !== "win32") return [];
  const win32 = loadFfi(log);
  if (!win32) return [];
  try {
    return enumerate(win32);
  } catch (err) {
    log?.warn(`window enumeration failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

function loadFfi(log?: { warn(m: string): void }): Win32Ffi | null {
  if (ffi !== undefined) return ffi;
  let koffi: typeof import("koffi");
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    koffi = require("koffi") as typeof import("koffi");
  } catch {
    ffi = null;
    log?.warn("koffi not available; screenshot will not snap to windows");
    return null;
  }
  try {
    ffi = declareWin32(koffi);
  } catch (err) {
    ffi = null;
    log?.warn(`window enumeration failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return ffi;
}

function declareWin32(koffi: typeof import("koffi")): Win32Ffi {
  const user32 = koffi.load("user32.dll") as unknown as KoffiLib;
  const dwmapi = koffi.load("dwmapi.dll") as unknown as KoffiLib;
  // Both named types are registered purely so the signatures below can resolve them.
  koffi.struct("LajiSnipRect", {
    left: "long",
    top: "long",
    right: "long",
    bottom: "long",
  });
  const enumProc = koffi.proto("bool __stdcall LajiSnipEnumProc(void *hwnd, intptr lParam)");
  return {
    koffi,
    enumProcPtr: koffi.pointer(enumProc),
    enumWindows: user32.func("bool __stdcall EnumWindows(LajiSnipEnumProc *lpEnumFunc, intptr lParam)"),
    isWindowVisible: user32.func("bool __stdcall IsWindowVisible(void *hWnd)"),
    getWindowRect: user32.func("bool __stdcall GetWindowRect(void *hWnd, _Out_ LajiSnipRect *lpRect)"),
    getForegroundWindow: user32.func("void * __stdcall GetForegroundWindow()"),
    getWindowTextW: user32.func(
      "int __stdcall GetWindowTextW(void *hWnd, _Out_ uint16 *lpString, int nMaxCount)",
    ),
    dwmGetWindowAttribute: dwmapi.func(
      "long __stdcall DwmGetWindowAttribute(void *hwnd, uint dwAttribute, _Out_ LajiSnipRect *pvAttribute, uint cbAttribute)",
    ),
  };
}

function enumerate({ koffi, enumProcPtr, ...fn }: Win32Ffi): ListedWindow[] {
  const readRect = (hwnd: unknown): PxRect | null => {
    const extended: Partial<PxRect> = {};
    const hr = fn.dwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, extended, 16) as number;
    if (hr === 0 && isUsable(extended)) return extended as PxRect;
    const plain: Partial<PxRect> = {};
    if (!fn.getWindowRect(hwnd, plain)) return null;
    return isUsable(plain) ? (plain as PxRect) : null;
  };
  const readTitle = (hwnd: unknown): string => {
    const buf = new Uint16Array(256);
    const len = fn.getWindowTextW(hwnd, buf, 256) as number;
    if (len <= 0) return "";
    return Buffer.from(buf.buffer, buf.byteOffset, len * 2).toString("utf16le").replace(/\0.*$/s, "").trim();
  };

  const foreground = fn.getForegroundWindow();
  const foregroundRect = foreground ? readRect(foreground) : null;
  const found: ListedWindow[] = [];
  const callback = koffi.register((hwnd: unknown) => {
    if (found.length >= MAX_WINDOWS) return false;
    if (!fn.isWindowVisible(hwnd)) return true;
    const title = readTitle(hwnd);
    if (!title || title === "Program Manager") return true;
    const rect = readRect(hwnd);
    if (!rect) return true;
    if (rect.right - rect.left < MIN_EDGE || rect.bottom - rect.top < MIN_EDGE) return true;
    found.push({
      title,
      rect,
      foreground: foregroundRect != null && sameRect(rect, foregroundRect),
      hwnd: Number(koffi.address(hwnd)),
    });
    return true;
  }, enumProcPtr);
  try {
    fn.enumWindows(callback, 0);
  } finally {
    koffi.unregister(callback);
  }
  return found;
}

function isUsable(rect: Partial<PxRect>): rect is PxRect {
  return (
    typeof rect.left === "number" &&
    typeof rect.top === "number" &&
    typeof rect.right === "number" &&
    typeof rect.bottom === "number" &&
    rect.right > rect.left &&
    rect.bottom > rect.top
  );
}

function sameRect(a: PxRect, b: PxRect): boolean {
  return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
}
