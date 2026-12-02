// `laji-agent://` URL builders and parser.

import { AGENT_SCHEME, LEGACY_DESKTOP_SCHEME } from "./schemes";
import { isAbsolutePath } from "./paths";

export type AgentDeepLink =
  | { action: "open"; workspace: string }
  | { action: "focus"; workspace: string }
  /** An external surface (e.g. the desktop pet) asks the agent to open with a prefilled prompt. */
  | {
      action: "ask";
      workspace: string | null;
      text: string;
      from: AskSource | null;
      run: string | null;
      /** Pet character id (`from=pet` only): its own space is `<userData>/Pet/<id>`. */
      pet: string | null;
    }
  /** MCP OAuth loopback callback completed; desktop shows native dialog and focuses the app. */
  | { action: "oauth"; status: "success" | "error"; server: string; detail?: string }
  /**
   * An outside surface (desktop pet) asks the app to open one plugin entry panel.
   * `key` is the renderer entry key `<plugin id>#<entry id>`; the renderer only
   * opens an entry that some loaded plugin already registered, so a stale link
   * is a no-op rather than an error.
   */
  | { action: "plugin"; key: string };
const SCHEMES = [AGENT_SCHEME, LEGACY_DESKTOP_SCHEME] as const;

/** Renderer plugin entry key: `<plugin id>#<entry id>` (see `plugin-entries.ts`). */
const PLUGIN_ENTRY_KEY = /^[A-Za-z0-9_.-]+#[A-Za-z0-9_.-]+$/;

/**
 * Who fired the `ask` link. `pet` means the desktop pet, which has no workspace of its own;
 * the app routes such asks to its built-in Pet space instead of whatever project is open.
 */
export type AskSource = "pet";

export function buildAgentOpenUrl(workspace: string): string {
  if (!isAbsolutePath(workspace)) throw new Error("workspace must be an absolute path");
  const u = new URL(`${AGENT_SCHEME}://open`);
  u.searchParams.set("workspace", workspace);
  return u.toString();
}

export function buildAgentFocusUrl(workspace: string): string {
  if (!isAbsolutePath(workspace)) throw new Error("workspace must be an absolute path");
  const u = new URL(`${AGENT_SCHEME}://focus`);
  u.searchParams.set("workspace", workspace);
  return u.toString();
}

/**
 * Ask the agent to come forward with `text` sitting in the composer (not sent).
 * `text` may be empty: an outside surface that just wants the window focused
 * (desktop pet, launcher) sends the bare `ask` action.
 * `workspace` is optional: without it the app keeps whatever workspace is active,
 * which is what an outside surface can actually know about.
 */
export function buildAgentAskUrl(input: {
  text: string;
  workspace?: string | null;
  from?: AskSource | null;
  run?: string | null;
  /** Which desktop pet is asking; picks `<userData>/Pet/<pet>` and the sidebar group name. */
  pet?: string | null;
}): string {
  const text = input.text.trim();
  const u = new URL(`${AGENT_SCHEME}://ask`);
  if (text !== "") u.searchParams.set("text", text);
  const workspace = (input.workspace ?? "").trim();
  if (workspace !== "") {
    if (!isAbsolutePath(workspace)) throw new Error("workspace must be an absolute path");
    u.searchParams.set("workspace", workspace);
  }
  if (input.from === "pet") u.searchParams.set("from", "pet");
  const pet = normalizePetId(input.pet);
  if (pet !== "") u.searchParams.set("pet", pet);
  const run = (input.run ?? "").trim();
  if (run !== "") u.searchParams.set("run", run);
  return u.toString();
}

/**
 * `laji-agent://plugin?key=<plugin id>#<entry id>`: ask the app to open a plugin's own
 * panel (the desktop pet's 「小口袋」 jumps to the pet manager panel this way).
 */
export function buildAgentPluginUrl(key: string): string {
  const trimmed = key.trim();
  if (!PLUGIN_ENTRY_KEY.test(trimmed)) throw new Error("plugin entry key must be <plugin id>#<entry id>");
  const u = new URL(`${AGENT_SCHEME}://plugin`);
  u.searchParams.set("key", trimmed);
  return u.toString();
}

/**
 * A pet id becomes a directory name, so it must be safe to join onto `<userData>/Pet`.
 * Anything else (separators, `..`, wildcards) is dropped instead of normalized: a
 * mangled id would silently create a different workspace than the one the pet meant.
 */
export function normalizePetId(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "" || trimmed.length > 64) return "";
  if (!/^[A-Za-z0-9_.-]+$/.test(trimmed)) return "";
  if (trimmed === "." || trimmed === "..") return "";
  return trimmed;
}
/** Parse agent or legacy desktop open/focus links. */
export function parseAgentDeepLink(raw: string): AgentDeepLink | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const scheme = url.protocol.replace(/:$/, "");
  if (!SCHEMES.includes(scheme as (typeof SCHEMES)[number])) return null;
  const host = (url.host || "").toLowerCase();
  if (host === "oauth") {
    const status = url.searchParams.get("status") === "error" ? "error" : "success";
    const server = (url.searchParams.get("server") ?? "").trim();
    const detail = url.searchParams.get("detail")?.trim() || undefined;
    return { action: "oauth", status, server, detail };
  }
  if (host === "plugin") {
    // A properly encoded key is `?key=<id>%23<entry>`. A hand-written `?key=<id>#<entry>`
    // ends the query at `#` and leaves the entry in the fragment, so glue it back
    // instead of silently opening nothing.
    const key = ((url.searchParams.get("key") ?? "") + url.hash).trim();
    if (!PLUGIN_ENTRY_KEY.test(key)) return null;
    return { action: "plugin", key };
  }
  const action = (host || url.pathname.replace(/^\/+/, "")).toLowerCase();
  if (action === "ask") {
    const text = (url.searchParams.get("text") ?? "").trim();
    const rawWorkspace = url.searchParams.get("workspace");
    const workspace = rawWorkspace === null ? null : rawWorkspace.trim();
    if (workspace !== null && !isAbsolutePath(workspace)) return null;
    const from = (url.searchParams.get("from") ?? "").trim().toLowerCase() === "pet" ? "pet" : null;
    const run = (url.searchParams.get("run") ?? "").trim() || null;
    const pet = from === "pet" ? normalizePetId(url.searchParams.get("pet")) || null : null;
    return { action, workspace: workspace === "" ? null : workspace, text, from, run, pet };
  }
  if (action !== "open" && action !== "focus") return null;
  const workspace = url.searchParams.get("workspace");
  if (workspace === null) return null;
  const trimmed = workspace.trim();
  if (!isAbsolutePath(trimmed)) return null;
  return { action, workspace: trimmed };
}

export function agentDeepLinkFromArgv(argv: readonly string[]): AgentDeepLink | null {
  for (const arg of argv) {
    if (arg.includes("://")) {
      const parsed = parseAgentDeepLink(arg);
      if (parsed) return parsed;
    }
  }
  return null;
}
