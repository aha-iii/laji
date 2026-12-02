// Auto vertical scrolling screenshot. The overlay is hidden first, then this drives the window
// under the chosen region with wheel input, captures the region after each step, and stitches the
// frames by correlating the vertical overlap between consecutive captures. Windows-only; returns
// a null png with a short reason when koffi (wheel input) is unavailable or the region never moved.

import { desktopCapturer, nativeImage, screen } from "electron";

/** Region in display-local DIP, as sent by the overlay (`sel` is CSS px == DIP here). */
export interface ScrollRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ScrollTargetWindow {
  hwnd: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface ScrollCaptureOptions {
  display: Electron.Display;
  region: ScrollRegion;
  log: { warn(message: string): void; info?(message: string): void };
  /** Called after every stitched step so the UI can show progress. */
  onProgress?: (progress: ScrollCaptureProgress) => void;
  /** When this turns true the capture stops at the next step and keeps what it has. */
  shouldStop?: () => boolean;
  /**
   * Our own top-level windows (the snip overlay). The overlay stays on screen and covers the whole
   * display, so it is the window under the cursor; these handles are stepped past to reach the
   * window the user actually selected.
   */
  skipWindows?: number[];
  /**
   * Top-level windows as they were listed *before* the overlay appeared (topmost first, physical
   * pixels). The overlay's own presence makes a live lookup unreliable, so the target is normally
   * picked from this snapshot — it is also exactly what the frozen image shows.
   */
  candidates?: ScrollTargetWindow[];
  /**
   * Manual mode: the user drives the scrolling with their own wheel and the capture only watches the
   * region for movement. No wheel is injected on a timer.
   */
  manual?: boolean;
  /** Called once the capture is under way, with a function that re-raises the target window. */
  onTarget?: (raise: () => void) => void;
}

export interface ScrollCaptureProgress {
  /** Steps stitched so far. */
  steps: number;
  /** Height of the stitched image in physical pixels. */
  heightPx: number;
  /** Height of the captured viewport in physical pixels. */
  viewportPx: number;
}

export interface ScrollCaptureOutcome {
  png: Buffer | null;
  /** Short, user-showable reason; empty on success. */
  reason: string;
}

interface Frame {
  data: Uint8Array;
  width: number;
  height: number;
}

const WHEEL_DELTA = 120;
const NOTCHES_PER_STEP = 3;
const STEP_SETTLE_MS = 320;
const ACTIVATE_SETTLE_MS = 220;
const HIDE_SETTLE_MS = 160;
const MAX_STEPS = 60;
/** Manual mode polls instead of injecting, so it is bounded by time rather than by steps. */
const MAX_POLLS = 600;
const MAX_HEIGHT_PX = 22_000;
const MIN_SHIFT_PX = 6;
/** Scroll animations outlive one fixed settle window; keep looking until the picture rests. */
const SETTLE_POLL_MS = 140;
const SETTLE_MAX_MS = 1200;
/** Upper bound of the manual-mode idle poll interval. */
const IDLE_POLL_MAX_MS = 1400;
/** Mean per-channel difference at or below this counts as "the picture did not change". */
const STILL_COST = 1.5;
/** Wheel injections per step before that step counts as fruitless. */
const STEP_ATTEMPTS = 3;
/** Consecutive fruitless steps before the capture gives up. */
const MAX_FRUITLESS_STEPS = 2;
const SHIFT_COST_LIMIT = 24;
const SAMPLE_COLS = 40;
const SAMPLE_ROWS = 28;
const GA_ROOT = 2;
const GW_HWNDNEXT = 2;
const SW_RESTORE = 9;
const MOUSEEVENTF_WHEEL = 0x0800;
const WM_MOUSEWHEEL = 0x020a;
/** The z-order walk is bounded: plenty of windows for a screen that is a few layers deep. */
const MAX_Z_STEPS = 64;

interface KoffiFunc {
  (...args: unknown[]): unknown;
}

interface KoffiLib {
  load(path: string): { func(signature: string): KoffiFunc };
  struct(name: string, shape: Record<string, string>): unknown;
  address(value: unknown): number;
}

interface InputFfi {
  setCursorPos(x: number, y: number): unknown;
  mouseEvent(flags: number, dx: number, dy: number, data: number, extraInfo: number): unknown;
  windowFromPoint(point: { x: number; y: number }): unknown;
  getAncestor(hwnd: unknown, flags: number): unknown;
  getWindow(hwnd: unknown, cmd: number): unknown;
  getForegroundWindow(): unknown;
  isWindowVisible(hwnd: unknown): boolean;
  windowRect(hwnd: unknown): { left: number; top: number; right: number; bottom: number } | null;
  showWindow(hwnd: unknown, cmd: number): unknown;
  bringWindowToTop(hwnd: unknown): unknown;
  setForegroundWindow(hwnd: unknown): unknown;
  postMessage(hwnd: unknown, msg: number, wParam: number, lParam: number): unknown;
  className(hwnd: unknown): string;
  windowTitle(hwnd: unknown): string;
  address(value: unknown): number;
}

/**
 * Declared once per process: koffi keeps a single global registry for named types and throws
 * `Duplicate type name` if the same one is declared twice (see win32-windows.ts).
 */
let ffi: InputFfi | null | undefined;

function loadFfi(log: ScrollCaptureOptions["log"]): InputFfi | null {
  if (ffi !== undefined) return ffi;
  if (process.platform !== "win32") {
    ffi = null;
    return null;
  }
  let koffi: KoffiLib;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    koffi = require("koffi") as KoffiLib;
  } catch {
    ffi = null;
    log.warn("koffi not available; scrolling screenshot is disabled");
    return null;
  }
  try {
    const user32 = koffi.load("user32.dll");
    koffi.struct("LajiScrollPoint", { x: "long", y: "long" });
    koffi.struct("LajiScrollRect", { left: "long", top: "long", right: "long", bottom: "long" });
    const getClassName = user32.func("int __stdcall GetClassNameW(void *hwnd, void *buf, int max)") as (
      hwnd: unknown,
      buf: Buffer,
      max: number,
    ) => number;
    const getWindowText = user32.func("int __stdcall GetWindowTextW(void *hwnd, void *buf, int max)") as (
      hwnd: unknown,
      buf: Buffer,
      max: number,
    ) => number;
    const getWindowRect = user32.func("bool __stdcall GetWindowRect(void *hwnd, _Out_ LajiScrollRect *rect)") as (
      hwnd: unknown,
      rect: Record<string, number>,
    ) => boolean;
    const isWindowVisible = user32.func("bool __stdcall IsWindowVisible(void *hwnd)") as (hwnd: unknown) => boolean;
    ffi = {
      setCursorPos: user32.func("bool __stdcall SetCursorPos(int X, int Y)"),
      mouseEvent: user32.func(
        "void __stdcall mouse_event(uint dwFlags, int dx, int dy, int dwData, intptr dwExtraInfo)",
      ),
      windowFromPoint: user32.func("void * __stdcall WindowFromPoint(LajiScrollPoint pt)"),
      getAncestor: user32.func("void * __stdcall GetAncestor(void *hwnd, uint gaFlags)"),
      getWindow: user32.func("void * __stdcall GetWindow(void *hwnd, uint cmd)"),
      getForegroundWindow: user32.func("void * __stdcall GetForegroundWindow()"),
      isWindowVisible,
      windowRect: (hwnd: unknown): { left: number; top: number; right: number; bottom: number } | null => {
        if (!hwnd) return null;
        const rect: Record<string, number> = {};
        if (!getWindowRect(hwnd, rect)) return null;
        return typeof rect.left === "number" &&
          typeof rect.top === "number" &&
          typeof rect.right === "number" &&
          typeof rect.bottom === "number"
          ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
          : null;
      },
      showWindow: user32.func("bool __stdcall ShowWindow(void *hWnd, int nCmdShow)"),
      bringWindowToTop: user32.func("bool __stdcall BringWindowToTop(void *hWnd)"),
      setForegroundWindow: user32.func("bool __stdcall SetForegroundWindow(void *hWnd)"),
      postMessage: user32.func("bool __stdcall PostMessageW(void *hWnd, uint Msg, uintptr_t wParam, intptr_t lParam)"),
      className: (value: unknown): string => {
        if (!value) return "none";
        const buf = Buffer.alloc(512);
        const len = getClassName(value, buf, 256) as number;
        return len > 0 ? buf.toString("utf16le", 0, len * 2) : "";
      },
      windowTitle: (value: unknown): string => {
        if (!value) return "";
        const buf = Buffer.alloc(512);
        const len = getWindowText(value, buf, 256) as number;
        return len > 0 ? buf.toString("utf16le", 0, len * 2) : "";
      },
      address: (value: unknown): number => koffi.address(value),
    };
  } catch (err) {
    ffi = null;
    log.warn(`scrolling screenshot input setup failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return ffi;
}

export function isScrollRegion(value: unknown): value is ScrollRegion {
  if (typeof value !== "object" || value === null) return false;
  const region = value as Record<string, unknown>;
  return (["x", "y", "w", "h"] as const).every(
    (key) => typeof region[key] === "number" && Number.isFinite(region[key]),
  );
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const at = (buf: Uint8Array, index: number): number => buf[index] ?? 0;

/** Physical-pixel sub-rectangle of the captured display, cropped out of one screen grab. */
function cropFrame(bitmap: Uint8Array, srcW: number, srcH: number, region: Electron.Rectangle): Frame | null {
  const x = Math.max(0, Math.min(srcW - 1, Math.round(region.x)));
  const y = Math.max(0, Math.min(srcH - 1, Math.round(region.y)));
  const width = Math.min(Math.round(region.width), srcW - x);
  const height = Math.min(Math.round(region.height), srcH - y);
  if (width < 8 || height < 8) return null;
  const data = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    const from = ((y + row) * srcW + x) * 4;
    data.set(bitmap.subarray(from, from + width * 4), row * width * 4);
  }
  return { data, width, height };
}

async function grabRegion(
  display: Electron.Display,
  region: Electron.Rectangle,
  log: ScrollCaptureOptions["log"],
): Promise<Frame | null> {
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: {
      width: Math.max(1, Math.round(display.size.width * display.scaleFactor)),
      height: Math.max(1, Math.round(display.size.height * display.scaleFactor)),
    },
  });
  const source = sources.find((item) => String(item.display_id) === String(display.id)) ?? sources[0];
  if (!source || source.thumbnail.isEmpty()) return null;
  const size = source.thumbnail.getSize();
  const bitmap = source.thumbnail.toBitmap();
  if (bitmap.length < size.width * size.height * 4) {
    log.warn(`scroll grab size mismatch: bitmap=${bitmap.length} size=${size.width}x${size.height}`);
    return null;
  }
  return cropFrame(bitmap, size.width, size.height, region);
}

/** Mean per-channel difference of `next` shifted up by `shift` against `prev`, sampled sparsely. */
function shiftCost(prev: Frame, next: Frame, shift: number, rowStep: number, colStep: number): number {
  const w = prev.width;
  const h = prev.height;
  let cost = 0;
  let samples = 0;
  for (let y = shift; y < h; y += rowStep) {
    const prevRow = y * w * 4;
    const nextRow = (y - shift) * w * 4;
    for (let x = 0; x < w; x += colStep) {
      const a = prevRow + x * 4;
      const b = nextRow + x * 4;
      cost +=
        Math.abs(at(prev.data, a) - at(next.data, b)) +
        Math.abs(at(prev.data, a + 1) - at(next.data, b + 1)) +
        Math.abs(at(prev.data, a + 2) - at(next.data, b + 2));
      samples += 3;
    }
  }
  return samples === 0 ? Number.POSITIVE_INFINITY : cost / samples;
}

/**
 * Best vertical shift `s` such that `next`'s rows `[0, h - s)` match `prev`'s rows `[s, h)`.
 * Returns 0 when the frames are identical, blank, or the match is unreliable — all of which mean
 * "no further scrolling happened", so the caller stops. A coarse pass finds the neighbourhood and a
 * fine pass pins it down: searching every pixel of a tall region is far too slow to poll with.
 */
function findVerticalShift(prev: Frame, next: Frame): number {
  const w = prev.width;
  const h = prev.height;
  if (w !== next.width || h !== next.height) return 0;
  const colStep = Math.max(1, Math.floor(w / SAMPLE_COLS));
  const rowStep = Math.max(1, Math.floor(h / SAMPLE_ROWS));
  const maxShift = Math.floor(h * 0.9);
  const coarse = 4;
  let coarseBest = 0;
  let coarseCost = Number.POSITIVE_INFINITY;
  for (let shift = 0; shift <= maxShift; shift += coarse) {
    const cost = shiftCost(prev, next, shift, rowStep * 2, colStep * 2);
    if (cost < coarseCost) {
      coarseCost = cost;
      coarseBest = shift;
    }
  }
  let best = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  let zeroCost = Number.POSITIVE_INFINITY;
  const from = Math.max(0, coarseBest - coarse);
  const to = Math.min(maxShift, coarseBest + coarse);
  for (let shift = from; shift <= to; shift += 1) {
    const avg = shiftCost(prev, next, shift, rowStep, colStep);
    if (shift === 0) zeroCost = avg;
    if (avg < bestCost) {
      bestCost = avg;
      best = shift;
    }
  }
  if (zeroCost === Number.POSITIVE_INFINITY) zeroCost = shiftCost(prev, next, 0, rowStep, colStep);
  if (bestCost > SHIFT_COST_LIMIT) return 0;
  // A shift only counts when the overlap is clearly better than standing still; without this the
  // noise of a repaint (caret, hover, animation) reads as a tiny 2-3px scroll and ends the capture.
  if (best > 0 && bestCost > zeroCost - 2) return 0;
  return best;
}

/** Mean per-channel difference of the same pixels in two frames; `Infinity` on a size mismatch. */
function frameCost(a: Frame, b: Frame): number {
  if (a.width !== b.width || a.height !== b.height) return Number.POSITIVE_INFINITY;
  const colStep = Math.max(1, Math.floor(a.width / SAMPLE_COLS));
  const rowStep = Math.max(1, Math.floor(a.height / SAMPLE_ROWS));
  let cost = 0;
  let samples = 0;
  for (let y = 0; y < a.height; y += rowStep) {
    const row = y * a.width * 4;
    for (let x = 0; x < a.width; x += colStep) {
      const i = row + x * 4;
      cost +=
        Math.abs(at(a.data, i) - at(b.data, i)) +
        Math.abs(at(a.data, i + 1) - at(b.data, i + 1)) +
        Math.abs(at(a.data, i + 2) - at(b.data, i + 2));
      samples += 3;
    }
  }
  return samples === 0 ? Number.POSITIVE_INFINITY : cost / samples;
}

/**
 * Grab the region until the picture rests: a scroll animation that started when the wheel was
 * injected can still be mid-flight one fixed settle window later, which reads as "nothing moved".
 * Returns the last frame, or null when the region cannot be captured at all.
 */
async function grabSettled(
  display: Electron.Display,
  region: Electron.Rectangle,
  log: ScrollCaptureOptions["log"],
  reference: Frame,
): Promise<Frame | null> {
  let current = await grabRegion(display, region, log);
  if (!current) return null;
  const deadline = Date.now() + SETTLE_MAX_MS;
  while (frameCost(reference, current) > STILL_COST && Date.now() < deadline) {
    await delay(SETTLE_POLL_MS);
    const next = await grabRegion(display, region, log);
    if (!next) return current;
    const moving = frameCost(current, next) > STILL_COST;
    current = next;
    if (!moving) break;
  }
  return current;
}

/** Does the window's rectangle contain the point (physical pixels)? */
function windowContains(input: InputFfi, hwnd: unknown, point: { x: number; y: number }): boolean {
  const rect = input.windowRect(hwnd);
  return !!rect && point.x >= rect.left && point.x < rect.right && point.y >= rect.top && point.y < rect.bottom;
}

function handleAddress(input: InputFfi, hwnd: unknown): number {
  if (typeof hwnd === "number") return hwnd;
  try {
    // koffi hands back a BigInt for pointer addresses; normalise so it compares with plain numbers.
    return Number(input.address(hwnd));
  } catch {
    return 0;
  }
}

interface ScrollTarget {
  /** Top-level window to raise and focus. */
  root: unknown;
  /** Window to post the raw wheel message to: the child under the point when it belongs to root. */
  leaf: unknown;
}

/**
 * Top-level window under `point`, stepping past our own windows. The snip overlay stays on screen
 * now, so WindowFromPoint answers with the overlay itself — walking the z-order down from there
 * reaches the window the user actually selected.
 */
function windowUnderRegion(input: InputFfi, point: { x: number; y: number }, skip: number[]): ScrollTarget | null {
  const hit = input.windowFromPoint(point);
  const hitRoot = hit ? input.getAncestor(hit, GA_ROOT) : null;
  let candidate = hitRoot;
  for (let i = 0; candidate && i < MAX_Z_STEPS; i += 1) {
    const skipped = skip.includes(handleAddress(input, candidate));
    if (!skipped && input.isWindowVisible(candidate) && windowContains(input, candidate, point)) {
      const leaf = hit && sameWindow(input, hitRoot, candidate) ? hit : candidate;
      return { root: candidate, leaf };
    }
    candidate = input.getWindow(candidate, GW_HWNDNEXT);
  }
  return null;
}

/** Wheel as a raw message, for windows that ignore injected wheel input. */
function postWheel(input: InputFfi, hwnd: unknown, point: { x: number; y: number }, delta: number): void {
  const wParam = ((delta & 0xffff) << 16) >>> 0;
  const lParam = (((point.y & 0xffff) << 16) | (point.x & 0xffff)) | 0;
  input.postMessage(hwnd, WM_MOUSEWHEEL, wParam, lParam);
}

/** Stitched PNG of the region taller than the viewport, or a null png with a short reason. */
export async function captureScrolling(options: ScrollCaptureOptions): Promise<ScrollCaptureOutcome> {
  const { display, region, log } = options;
  const input = loadFfi(log);
  if (!input) return { png: null, reason: "输入模拟不可用" };

  const scale = display.scaleFactor;
  const local: Electron.Rectangle = {
    x: region.x * scale,
    y: region.y * scale,
    width: region.w * scale,
    height: region.h * scale,
  };

  const origin = screen.dipToScreenPoint({ x: display.bounds.x, y: display.bounds.y });
  const point = {
    x: Math.round(origin.x + (region.x + region.w / 2) * scale),
    y: Math.round(origin.y + (region.y + region.h / 2) * scale),
  };

  // Put the cursor over the region and raise the window under it: a wheel message only reaches the
  // focused window. Our overlay covers that point, so the target is resolved by stepping past the
  // overlay in the z-order. Windows denies the raise to a background caller, so verify it worked.
  input.setCursorPos(point.x, point.y);
  // The overlay is transparent to the mouse while a capture runs, so this hit test reaches the real
  // window (and its child widget) instead of our own overlay. The pre-overlay snapshot is the
  // fallback for the top-level handle.
  const live = windowUnderRegion(input, point, options.skipWindows ?? []);
  const fromSnapshot = live
    ? undefined
    : (options.candidates ?? []).find(
        (w) => point.x >= w.left && point.x < w.right && point.y >= w.top && point.y < w.bottom,
      );
  const target = live ?? (fromSnapshot ? { root: fromSnapshot.hwnd, leaf: fromSnapshot.hwnd } : null);
  const root = target?.root ?? null;
  const hwnd = target?.leaf ?? null;
  log.warn(
    `scroll capture target pick: under=${describe(input, input.windowFromPoint(point))} source=${live ? "hit-test" : fromSnapshot ? "snapshot" : "none"} picked=${describe(input, root)}`,
  );
  const raise = (): void => {
    if (!root) return;
    input.showWindow(root, SW_RESTORE);
    input.bringWindowToTop(root);
    input.setForegroundWindow(root);
  };
  let focused = false;
  if (!options.manual) {
    raise();
    await delay(ACTIVATE_SETTLE_MS);
    focused = sameWindow(input, input.getForegroundWindow(), root);
    if (!focused) {
      raise();
      await delay(ACTIVATE_SETTLE_MS);
      focused = sameWindow(input, input.getForegroundWindow(), root);
    }
  } else {
    // Chromium only acts on a wheel while its window is active, so the target takes the foreground.
    // Our process owns it at this point (the user just clicked the overlay), so Windows allows it.
    raise();
    await delay(ACTIVATE_SETTLE_MS);
    focused = sameWindow(input, input.getForegroundWindow(), root);
  }
  options.onTarget?.(raise);
  log.warn(
    `scroll capture: region=${region.x},${region.y} ${region.w}x${region.h} target=${describe(input, hwnd)} class=${input.className(hwnd)} title="${input.windowTitle(root)}" root=${describe(input, root)} foreground=${describe(input, input.getForegroundWindow())} focused=${focused}`,
  );

  const first = await grabRegion(display, local, log);
  if (!first) return { png: null, reason: "取不到画面" };

  let out = first.data.slice();
  let outHeight = first.height;
  let prev = first;
  let steps = 0;
  let fruitless = 0;
  let changed = false;
  /** Idle backoff for manual mode: while nothing moves, poll less often instead of burning CPU. */
  let idle = 0;

  for (let step = 0; step < (options.manual ? MAX_POLLS : MAX_STEPS) && outHeight < MAX_HEIGHT_PX; step += 1) {
    if (options.shouldStop?.()) break;
    // Clicking the overlay between steps moves the focus; take it back so the wheel lands on target.
    // In manual mode the overlay does that itself when the user moves back over the region.
    if (!options.manual && root && !sameWindow(input, input.getForegroundWindow(), root)) {
      raise();
      await delay(ACTIVATE_SETTLE_MS);
    }
    let next: Frame | null = null;
    let shift = 0;
    if (options.manual) {
      // The user scrolls; just look at what the region shows now. Idle polls back off so an open
      // capture does not keep re-capturing the screen while nothing happens.
      await delay(Math.min(IDLE_POLL_MAX_MS, STEP_SETTLE_MS + idle * 350));
      next = await grabSettled(display, local, log, prev);
      if (!next) break;
      if (frameCost(prev, next) > STILL_COST) changed = true;
      shift = findVerticalShift(prev, next);
      idle = shift > 0 ? 0 : Math.min(idle + 1, 3);
    } else {
      for (let attempt = 0; attempt < STEP_ATTEMPTS && shift <= 0; attempt += 1) {
        if (attempt === 0) input.mouseEvent(MOUSEEVENTF_WHEEL, 0, 0, -WHEEL_DELTA * NOTCHES_PER_STEP, 0);
        // Injected wheel input is ignored by some windows; a raw message is the fallback.
        else if (hwnd) postWheel(input, hwnd, point, -WHEEL_DELTA * NOTCHES_PER_STEP);
        await delay(STEP_SETTLE_MS);
        next = await grabSettled(display, local, log, prev);
        if (!next) break;
        if (frameCost(prev, next) > STILL_COST) changed = true;
        shift = findVerticalShift(prev, next);
      }
    }
    if (!next) break;
    if (shift <= 0) {
      // A single fruitless step can just be a slow frame; give up only when it repeats. Manual mode
      // keeps watching: the user may simply be pausing between scrolls.
      if (options.manual) continue;
      fruitless += 1;
      if (fruitless >= MAX_FRUITLESS_STEPS) break;
      continue;
    }
    fruitless = 0;
    const grown = new Uint8Array((outHeight + shift) * first.width * 4);
    grown.set(out, 0);
    grown.set(next.data.subarray((next.height - shift) * next.width * 4), outHeight * next.width * 4);
    out = grown;
    outHeight += shift;
    prev = next;
    steps += 1;
    options.onProgress?.({ steps, heightPx: outHeight, viewportPx: first.height });
  }

  log.warn(
    `scroll capture: steps=${steps} stitchedHeight=${outHeight} viewport=${first.height} changed=${changed} focused=${focused}`,
  );
  if (outHeight <= first.height + MIN_SHIFT_PX) {
    if (changed) return { png: null, reason: "选区内容有变化但没有滚动" };
    if (!focused && root) return { png: null, reason: "目标窗口没拿到焦点" };
    // Manual mode has no wheel to inject, so it cannot probe for an upward scroll either.
    if (options.manual) return { png: null, reason: "选区内容没有滚动" };
    // Nothing moved downward. If the same area does move upward it is simply already at its end —
    // a chat opens on its newest message, so there is nothing below to add. Undo the test scroll.
    const base = prev;
    const up = -WHEEL_DELTA * NOTCHES_PER_STEP;
    input.mouseEvent(MOUSEEVENTF_WHEEL, 0, 0, -up, 0);
    if (hwnd) postWheel(input, hwnd, point, -up);
    await delay(STEP_SETTLE_MS);
    const scrolledUp = await grabSettled(display, local, log, base);
    input.mouseEvent(MOUSEEVENTF_WHEEL, 0, 0, up, 0);
    if (hwnd) postWheel(input, hwnd, point, up);
    if (scrolledUp && findVerticalShift(scrolledUp, base) > MIN_SHIFT_PX) {
      return { png: null, reason: "选区内容已经在底部" };
    }
    return { png: null, reason: "选区内容没有滚动" };
  }

  const image = nativeImage.createFromBitmap(Buffer.from(out), { width: first.width, height: outHeight });
  return { png: image.toPNG(), reason: "" };
}

function describe(input: InputFfi, handle: unknown): string {
  if (typeof handle === "number") return handle > 0 ? `0x${handle.toString(16)}` : "none";
  if (!handle) return "none";
  try {
    return `0x${input.address(handle).toString(16)}`;
  } catch {
    return "set";
  }
}

/** Same native window? Compares addresses, because the FFI hands back a fresh wrapper object. */
function sameWindow(input: InputFfi, a: unknown, b: unknown): boolean {
  const left = handleAddress(input, a);
  const right = handleAddress(input, b);
  return left !== 0 && left === right;
}

export { HIDE_SETTLE_MS };
