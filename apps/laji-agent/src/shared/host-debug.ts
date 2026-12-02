// Loopback contract between the Rust agent tools and the desktop host.
//
// The agent cannot reach into its own Electron renderer, so the desktop host
// exposes a small authenticated HTTP bridge and publishes its address in
// `<laji root>/run/host-bridge.endpoint` — the same discovery convention as
// `daemon.endpoint` (see `crates/laji-core/src/transport.rs`).
//
// Trust model: bind 127.0.0.1 only, per-start 32-byte token, token file lives in
// the per-user data dir. A loopback peer without the token cannot execute code.

export const HOST_DEBUG_HOST = "127.0.0.1";

/** File name inside `runtime_dir()` (`%LOCALAPPDATA%\laji\run` on Windows). */
export const HOST_DEBUG_ENDPOINT_FILE = "host-bridge.endpoint";

export const HOST_DEBUG_ENDPOINT_VERSION = 1;

/** 32 bytes hex-encoded, matching `transport::TOKEN_BYTES`. */
export const HOST_DEBUG_TOKEN_BYTES = 32;

export const HOST_DEBUG_ROUTES = {
  eval: "/debug/eval",
  input: "/debug/input",
  probe: "/debug/probe",
} as const;

export type HostDebugMetric = "dom_mutations" | "ipc_calls" | "long_tasks";

export interface HostDebugEndpointFile {
  version: number;
  kind: "http";
  /** `host:port` */
  addr: string;
  token: string;
}

export interface HostDebugKeyEvent {
  kind: "key";
  key: string;
  modifiers?: Array<"control" | "shift" | "alt" | "meta">;
  type?: "keyDown" | "keyUp" | "char";
}

export interface HostDebugMouseEvent {
  kind: "mouse";
  x: number;
  y: number;
  button?: "left" | "middle" | "right";
  /** When present, performs mouseDown → N mouseMove steps → mouseUp. */
  drag?: { to_x: number; to_y: number; steps?: number };
}

export type HostDebugInputEvent = HostDebugKeyEvent | HostDebugMouseEvent;

/** Counters owned by the main process (the renderer cannot observe its own IPC). */
export type HostDebugIpcCounters = Record<string, number>;

export interface HostDebugProbeResult {
  durationMs: number;
  root: string;
  domMutations: number;
  childListMutations: number;
  characterDataMutations: number;
  hotspots: Array<[string, number]>;
  longTasks: number;
  longTaskMs: number;
  /** Delta of `hub.dispatchInvoke` calls over the probe window, keyed by method. */
  ipcCalls?: HostDebugIpcCounters;
  /** Non-fatal notes, e.g. a metric that could not be collected. */
  notes?: string[];
}

/**
 * Self-contained probe injected into the renderer via `executeJavaScript`.
 *
 * Kept as a string (not a function) so bundling/minification cannot alter it.
 * Deliberately avoids template literals so it survives being embedded verbatim.
 */
export const HOST_DEBUG_PROBE_SOURCE = [
  "async function (opts) {",
  "  opts = opts || {};",
  "  var dur = typeof opts.durationMs === 'number' && opts.durationMs > 0",
  "    ? Math.min(opts.durationMs, 15000) : 1500;",
  "  var root = null;",
  "  try { root = document.querySelector(opts.root || '.conversation'); } catch (e) { root = null; }",
  "  if (!root) root = document.body;",
  "  var muts = 0, childList = 0, charData = 0;",
  "  var hot = Object.create(null);",
  "  var obs = new MutationObserver(function (records) {",
  "    for (var i = 0; i < records.length; i++) {",
  "      var r = records[i];",
  "      muts++;",
  "      if (r.type === 'characterData') charData++; else childList++;",
  "      var t = r.target;",
  "      var el = t && t.nodeType === 1 ? t : (t && t.parentElement ? t.parentElement : null);",
  "      var key = 'unknown';",
  "      if (el) {",
  "        var cn = el.className;",
  "        if (typeof cn === 'string' && cn) key = cn.split(/\\s+/)[0];",
  "        else key = el.tagName ? String(el.tagName).toLowerCase() : 'unknown';",
  "      }",
  "      hot[key] = (hot[key] || 0) + 1;",
  "    }",
  "  });",
  "  obs.observe(root, { subtree: true, childList: true, characterData: true });",
  "  var longTasks = 0, longTaskMs = 0, po = null;",
  "  try {",
  "    if (typeof PerformanceObserver === 'function') {",
  "      po = new PerformanceObserver(function (list) {",
  "        var es = list.getEntries();",
  "        for (var j = 0; j < es.length; j++) { longTasks++; longTaskMs += es[j].duration; }",
  "      });",
  "      po.observe({ entryTypes: ['longtask'] });",
  "    }",
  "  } catch (e) { po = null; }",
  "  await new Promise(function (r) { setTimeout(r, dur); });",
  "  obs.disconnect();",
  "  if (po) { try { po.disconnect(); } catch (e) {} }",
  "  var top = Object.keys(hot).map(function (k) { return [k, hot[k]]; })",
  "    .sort(function (a, b) { return b[1] - a[1]; }).slice(0, 10);",
  "  return {",
  "    durationMs: dur,",
  "    root: root === document.body ? 'body' : String(root.className || root.tagName),",
  "    domMutations: muts,",
  "    childListMutations: childList,",
  "    characterDataMutations: charData,",
  "    hotspots: top,",
  "    longTasks: longTasks,",
  "    longTaskMs: Math.round(longTaskMs)",
  "  };",
  "}",
].join("\n");
