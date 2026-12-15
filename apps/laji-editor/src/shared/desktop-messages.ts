// IPC contract between the Electron main process and the renderer.
//
// Two layers:
// 1. The chat session reuses the VS Code extension's `HostToWebview` /
//    `WebviewToHost` protocol verbatim (`@laji/client-core/shared/messages`): the renderer
//    posts `WebviewToHost` on `IPC_CHANNELS.sessionPost`, the main process pushes
//    `HostToWebview` on `IPC_CHANNELS.sessionEvent`. Both sides validate with the
//    upstream decoders, so the upstream React components and reducer run unchanged.
// 2. Desktop-only capabilities (workspaces, files, terminal, settings, secrets,
//    updater) go through one request/response channel (`IPC_CHANNELS.invoke`) whose
//    method names and payload shapes are declared in `DesktopInvokeMap`, plus a
//    push channel (`IPC_CHANNELS.desktopEvent`) for `DesktopEvent`.
//
// Every request is validated in the main process before dispatch: a compromised
// renderer must not be able to reach arbitrary handlers or pass foreign shapes.

import type { ConnectionState, EditorContext, UiMode } from "@laji/client-core/shared/model";
import type { IndexStatusResponseProto, ListToolsResponseProto, McpServerStatusProto, ReloadMcpServerResponseProto, DaemonModelCatalog } from "@laji/client-core/shared/protocol";

import type { McpServerForm } from "./mcp-config";
import type { ModelProbeRequest, ModelProbeResult } from "./providers";
import type { RunListEntry } from "./run-list";
import type { DesktopSettings } from "./settings";
import type { RecentWorkspace, WorkspaceSession } from "./state";
import type { UsageGroupBy, UsageReport } from "./usage";

export const IPC_CHANNELS = {
  sessionPost: "nerve:session:post",
  sessionEvent: "nerve:session:event",
  invoke: "nerve:invoke",
  desktopEvent: "nerve:desktop:event",
} as const;

// ---------------------------------------------------------------------------
// Payload types
// ---------------------------------------------------------------------------

/** `process.platform` value; kept as a plain union so the renderer needs no Node types. */
export type PlatformName = "aix" | "android" | "darwin" | "freebsd" | "haiku" | "linux" | "openbsd" | "sunos" | "win32" | "cygwin" | "netbsd";

export interface AppInfo {
  version: string;
  electron: string;
  platform: PlatformName;
  /** `app.isPackaged`. */
  packaged: boolean;
  userDataDir: string;
  /** OS login name for the sidebar profile row. */
  osUser: string;
  /** Where the sidecar binaries were found; null when none was located yet. */
  daemonLauncher: string | null;
  endpointFile: string;
}

export interface WorkspaceToolDefaultsView {
  skills: string[];
  connectors: string[];
}

export interface WorkspaceState {
  current: RecentWorkspace | null;
  recent: RecentWorkspace[];
  session: WorkspaceSession | null;
  /** Per-workspace bound skills/MCP for sidebar badges and composer seeding. */
  toolDefaultsByPath: Record<string, WorkspaceToolDefaultsView>;
}

export type TreeEntryKind = "file" | "dir";

export interface TreeEntry {
  name: string;
  /** Workspace-relative, `/` separated. */
  path: string;
  kind: TreeEntryKind;
  /** Matched `.gitignore` / default excludes; shown dimmed and not expanded by default. */
  ignored: boolean;
}

export interface FileContent {
  path: string;
  content: string;
  sizeBytes: number;
  /** Content cut at `FILE_READ_MAX_BYTES`. */
  truncated: boolean;
  /** Binary detection (NUL byte in the first 8 KiB); `content` is empty then. */
  binary: boolean;
}

export interface FileBlobPreview {
  path: string;
  mimeType: string;
  dataBase64: string;
  sizeBytes: number;
}

export interface FileMatchDto {
  path: string;
  score: number;
}

export interface SavePasteItemInput {
  /** Display / storage name; may be adjusted for collisions. */
  name: string;
  mimeType: string;
  /** Base64 payload when `sourcePath` is empty or outside the workspace. */
  dataBase64: string;
  /** Electron `File.path` when pasting files copied from the OS file manager. */
  sourcePath: string;
}

export interface SavedPasteItem {
  /** Workspace-relative path (`/` separated). */
  path: string;
  name: string;
  mimeType: string;
  binary: boolean;
}

export type TerminalCreateResult = { ok: true; id: string; shell: string } | { ok: false; error: string; hint: string };

export interface ToolsView {
  tools: ListToolsResponseProto["tools"];
  mcpServers: ListToolsResponseProto["mcp_servers"];
}

export type IndexView = { kind: "status"; status: IndexStatusResponseProto } | { kind: "unsupported" } | { kind: "error"; detail: string };

export type UpdaterStatus =
  | { state: "disabled"; reason: string }
  | { state: "checking" }
  | { state: "none" }
  | { state: "available"; version: string }
  | { state: "downloaded"; version: string }
  | { state: "error"; detail: string };

export interface SecretStatus {
  /** An API key is stored in encrypted secrets.bin. */
  present: boolean;
  /** A vendor key is available via process / user environment variables. */
  envPresent: boolean;
  /** `present || envPresent`; usable for daemon injection probes. */
  effective: boolean;
  /** `safeStorage.isEncryptionAvailable()`; when false the app refuses to store a key. */
  encryptionAvailable: boolean;
}

import type { CursorMcpServerEntry } from "./mcp-cursor-json";

export interface McpCustomCard {
  name: string;
  entry: CursorMcpServerEntry;
  summary: string;
  disabled: boolean;
}

export interface McpCustomListView {
  storePath: string;
  configPath: string;
  servers: McpCustomCard[];
}

export interface McpCustomSaveResult {
  storePath: string;
  configPath: string;
  name: string;
  disabled: boolean;
  /** New / renamed / disabled / removed entries need a daemon restart; edits reload in-process. */
  needsRestart: boolean;
}

/** MCP page data. `source` tells which RPC produced the list (older daemons only have ListTools). */
export interface McpListView {
  source: "listMcpServers" | "listTools";
  servers: McpServerStatusProto[];
  /** Daemon config file the "add server" form writes to. */
  configPath: string;
}

export interface McpConfigView {
  path: string;
  exists: boolean;
  /** Current file text (empty when the file does not exist). */
  text: string;
  /** `name` of every `[[mcp.servers]]` block found. */
  names: string[];
}

export interface McpConfigWriteResult {
  path: string;
  /** `<path>.bak` written before the change; null when the file did not exist yet. */
  backupPath: string | null;
  /** An existing block with the same name was replaced (add) / a block was removed (remove). */
  changed: boolean;
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

export type SkillScope = "global" | "workspace";
export type SkillSource = "market" | "custom" | "workspace";

export interface SkillCard {
  name: string;
  description: string;
  scope: SkillScope;
  path: string;
  enabled: boolean;
  source: SkillSource;
  installedAt?: string;
  /** First non-heading line of the body for list preview. */
  bodyPreview: string;
}

export interface SkillListView {
  globalDir: string;
  workspaceDir: string | null;
  registryPath: string;
  skills: SkillCard[];
}

export interface SkillMarketEntry {
  id: string;
  name: string;
  description: string;
  category: string;
  version: string;
  path: string;
  /** Directory containing SKILL.md (for full pack copy on install). */
  dir: string;
  /** bundled = shipped with app; remote = fetched catalog (future). */
  catalog: "bundled" | "remote";
  /** Display-only install count from pack metadata. */
  downloads: number;
  /** Display-only rating count from pack metadata. */
  rating: number;
  /** Optional external doc URL. */
  homepage: string;
  /** Third-party catalog publisher label (e.g. Superpowers, Anthropic). */
  publisher?: string;
  /** Highlight in market UI when true. */
  featured?: boolean;
}

export interface SkillMarketView {
  root: string;
  /** Primary catalog source kind after merge. */
  catalog: "bundled" | "remote" | "mixed";
  remote: SkillHubRemoteStatus;
  skills: SkillMarketEntry[];
}

export interface SkillHubRemoteStatus {
  /** Resolved catalog URL (file:// or https://). */
  url: string;
  ok: boolean;
  fetchedAt: string | null;
  fromCache: boolean;
  error: string | null;
  skillCount: number;
}

export type PluginTrustLevel = "L0" | "L1" | "L2" | "L3";

export interface PluginMarketEntry {
  id: string;
  name: string;
  description: string;
  category: string;
  version: string;
  kind: string[];
  trust: PluginTrustLevel;
  featured: boolean;
  publisher: string;
  permissions: string[];
  catalog: "bundled" | "remote";
  dir: string;
  downloads: number;
  homepage: string;
}

export interface PluginHubRemoteStatus {
  url: string;
  ok: boolean;
  fetchedAt: string | null;
  fromCache: boolean;
  error: string | null;
  pluginCount: number;
}

export interface PluginMarketView {
  catalog: "bundled" | "remote" | "mixed";
  remote: PluginHubRemoteStatus;
  plugins: PluginMarketEntry[];
}

export interface PluginCard {
  id: string;
  name: string;
  description: string;
  version: string;
  path: string;
  enabled: boolean;
  installedAt: string;
  skillCount: number;
  mcpCount: number;
  ruleCount: number;
  workbenchCount: number;
  contextLayerCount: number;
  expertCount: number;
}

export interface PluginListView {
  installRoot: string;
  registryPath: string;
  plugins: PluginCard[];
}

export interface PluginActionResult {
  id: string;
  enabled: boolean;
  needsRestart: boolean;
}

export interface PluginRuntimeView {
  registryPath: string;
  plugins: Array<{
    id: string;
    version: string;
    path: string;
    enabled: boolean;
    skillCount: number;
    mcpCount: number;
    ruleCount: number;
    workbenchCount: number;
    contextLayerCount: number;
    expertCount: number;
  }>;
}

export interface ExpertListView {
  expertsDir: string;
  registryPath: string;
  activeId: string | null;
  experts: ExpertCard[];
}

export interface ExpertCard {
  id: string;
  name: string;
  description: string;
  fileName: string;
  pluginPrefix: string;
  active: boolean;
}

export interface SkillSaveResult {
  name: string;
  scope: SkillScope;
  path: string;
  enabled: boolean;
  /** 本机这个 scope 之前没有同名技能（新装），区别于覆盖安装/重新保存。 */
  isNew?: boolean;
}

export interface UsageQuery {
  groupBy: UsageGroupBy;
  /** Empty = every workspace. */
  workspaceRoot: string;
  /** 0 = unbounded. */
  sinceMs: number;
  untilMs: number;
}

// ---------------------------------------------------------------------------
// Request / response map
// ---------------------------------------------------------------------------

export interface DesktopInvokeMap {
  "app:info": { params: Record<string, never>; result: AppInfo };
  "workspace:state": { params: Record<string, never>; result: WorkspaceState };
  /** Native directory dialog; null when dismissed. Opening is a separate step so the renderer can confirm. */
  "workspace:pick": { params: Record<string, never>; result: string | null };
  "workspace:open": { params: { path: string }; result: WorkspaceState };
  "workspace:remove": { params: { path: string }; result: WorkspaceState };
  /** Sidebar drag reorder; workbench (if any) stays pinned first. */
  "workspace:reorder": { params: { paths: string[] }; result: WorkspaceState };
  /** Bind default skills / MCP connectors for new tasks in a workspace. */
  "workspace:setToolDefaults": {
    params: { path: string; defaultSkills?: string[]; defaultConnectors?: string[] };
    result: WorkspaceState;
  };
  /** Persist composer skill/MCP picks for one sidebar task (session root or draft id). */
  "session:setToolSelection": {
    params: {
      path: string;
      sessionRootRunId: string;
      skills?: string[];
      connectors?: string[];
    };
    result: WorkspaceState;
  };
  /** Move saved tool picks from a draft row to the new session root after first send. */
  "session:migrateToolSelection": {
    params: { path: string; fromSessionRootRunId: string; toSessionRootRunId: string };
    result: WorkspaceState;
  };
  "runs:list": { params: Record<string, never>; result: RunListEntry[] };
  /** Remove a task from the sidebar list (daemon run history is kept). */
  "runs:dismiss": {
    params: { workspaceRoot: string; sessionRootRunId: string };
    result: { dismissedTaskKeys: string[]; deletedRunIds: string[] };
  };
  /** Switch workspace (when needed) and replay a sidebar task without blanking the chat first. */
  "runs:open": { params: { runId: string; workspaceRoot: string }; result: null };
  "files:search": { params: { query: string; limit: number }; result: FileMatchDto[] };
  "files:tree": { params: { dir: string }; result: TreeEntry[] };
  "files:read": { params: { path: string }; result: FileContent };
  /** Read a workspace file as base64 for image previews (size-capped). */
  "files:readBlob": { params: { path: string }; result: FileBlobPreview | null };
  "files:write": { params: { path: string; content: string }; result: { path: string; sizeBytes: number } };
  /** Save pasted / dropped clipboard files into `.laji/paste/` or reuse in-workspace paths. */
  "files:savePaste": { params: { items: SavePasteItemInput[] }; result: SavedPasteItem[] };
  "files:openExternal": { params: { path: string }; result: boolean };
  "files:revealInFolder": { params: { path: string }; result: boolean };
  "settings:get": { params: Record<string, never>; result: DesktopSettings };
  "settings:set": { params: { settings: DesktopSettings }; result: DesktopSettings };
  "secrets:status": { params: Record<string, never>; result: SecretStatus };
  /** Empty string removes the stored key. */
  "secrets:setApiKey": { params: { apiKey: string }; result: SecretStatus };
  "secrets:setModelApiKey": { params: { modelId: string; apiKey: string }; result: boolean };
  "secrets:modelKeyStatus": { params: { modelIds: string[] }; result: Record<string, boolean> };
  "daemon:connection": { params: Record<string, never>; result: ConnectionState };
  "daemon:restart": { params: Record<string, never>; result: ConnectionState };
  "daemon:reconnect": { params: Record<string, never>; result: ConnectionState };
  "daemon:tools": { params: Record<string, never>; result: ToolsView };
  "daemon:indexStatus": { params: Record<string, never>; result: IndexView };
  "daemon:rebuildIndex": { params: Record<string, never>; result: IndexView };
  "terminal:create": { params: { cols: number; rows: number }; result: TerminalCreateResult };
  "terminal:write": { params: { id: string; data: string }; result: null };
  "terminal:resize": { params: { id: string; cols: number; rows: number }; result: null };
  "terminal:kill": { params: { id: string }; result: null };
  /** Tab completion via daemon `Complete` RPC (Monaco inline completions). */
  "complete:request": {
    params: { path: string; line: number; column: number; prefix: string; suffix: string };
    result: { text: string };
  };
  /** Active Monaco document / selection; the session attaches it on send like the extension's active editor. */
  "editor:context": { params: { editor: EditorContext }; result: null };
  "session:setMode": { params: { mode: UiMode }; result: null };
  "updater:check": { params: Record<string, never>; result: UpdaterStatus };
  "updater:install": { params: Record<string, never>; result: null };
  "shell:openExternal": { params: { url: string }; result: boolean };
  /** Connection test for the wizard / settings: calls the provider's models endpoint from the main process. */
  "model:probe": { params: { request: ModelProbeRequest }; result: ModelProbeResult };
  /** Desensitized model list from lajid (SyncPlan / config.toml). */
  "models:catalog": { params: Record<string, never>; result: DaemonModelCatalog | null };
  /** Usage page: `GetUsage` when the daemon has it, else the local ledger. */
  "usage:report": { params: { query: UsageQuery }; result: UsageReport };
  "mcp:list": { params: Record<string, never>; result: McpListView };
  "mcp:reload": { params: { name: string }; result: ReloadMcpServerResponseProto };
  "mcp:config": { params: Record<string, never>; result: McpConfigView };
  "mcp:addServer": { params: { form: McpServerForm }; result: McpConfigWriteResult };
  "mcp:removeServer": { params: { name: string }; result: McpConfigWriteResult };
  "mcp:customList": { params: Record<string, never>; result: McpCustomListView };
  /** `text` is a single-key Cursor JSON snippet; `previousName` when renaming on edit. */
  "mcp:customSave": { params: { text: string; previousName?: string }; result: McpCustomSaveResult };
  "mcp:customDelete": { params: { name: string }; result: McpCustomSaveResult };
  /** Open a path in the OS file manager / default editor (config files outside the workspace). */
  "shell:openPath": { params: { path: string }; result: boolean };
  "agent:focus": { params: { workspace: string }; result: null };
  "skills:list": { params: Record<string, never>; result: SkillListView };
  "skills:market": { params: { refresh?: boolean }; result: SkillMarketView };
  "skills:install": { params: { id: string; scope: SkillScope; workspaces?: string[] }; result: SkillSaveResult };
  "skills:uninstall": { params: { name: string }; result: SkillSaveResult };
  "skills:toggle": { params: { name: string; scope: SkillScope; enabled: boolean }; result: SkillSaveResult };
  "skills:save": { params: { text: string; scope: SkillScope; previousName?: string }; result: SkillSaveResult };
  "skills:read": { params: { name: string; scope: SkillScope }; result: string };
  "skills:delete": { params: { name: string; scope: SkillScope }; result: SkillSaveResult };
  /** Native file picker for SKILL.md; null when dismissed. */
  "skills:pickUpload": { params: Record<string, never>; result: string | null };
  "skills:upload": { params: { sourcePath: string; scope: SkillScope }; result: SkillSaveResult };
  "plugins:market": { params: { refresh?: boolean }; result: PluginMarketView };
  "plugins:list": { params: Record<string, never>; result: PluginListView };
  "plugins:install": { params: { id: string }; result: PluginActionResult };
  "plugins:enable": { params: { id: string }; result: PluginActionResult };
  "plugins:disable": { params: { id: string }; result: PluginActionResult };
  "plugins:uninstall": { params: { id: string }; result: PluginActionResult };
  /** Native directory picker for plugin pack root; null when dismissed. */
  "plugins:pickInstall": { params: Record<string, never>; result: string | null };
  /** Install from local directory containing laji.plugin.toml. */
  "plugins:installPath": { params: { sourcePath: string }; result: PluginActionResult };
  /** Daemon view of plugins-registry.json; null when RPC unavailable. */
  "plugins:runtime": { params: Record<string, never>; result: PluginRuntimeView | null };
  "experts:list": { params: Record<string, never>; result: ExpertListView };
  "experts:setActive": { params: { id: string | null }; result: ExpertListView };
}

export type InvokeMethod = keyof DesktopInvokeMap;
export type InvokeParams<M extends InvokeMethod> = DesktopInvokeMap[M]["params"];
export type InvokeResult<M extends InvokeMethod> = DesktopInvokeMap[M]["result"];

export interface InvokeRequest<M extends InvokeMethod = InvokeMethod> {
  method: M;
  params: InvokeParams<M>;
}

/** Wire envelope for `ipcMain.handle`: errors travel as data so the renderer gets the message, not a stringified stack. */
export type InvokeResponse<T> = { ok: true; result: T } | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Push events (main → renderer)
// ---------------------------------------------------------------------------

export type DesktopEvent =
  | { type: "workspace"; state: WorkspaceState }
  | { type: "settings"; settings: DesktopSettings }
  | { type: "terminal:data"; id: string; data: string }
  | { type: "terminal:exit"; id: string; exitCode: number }
  /** The session asked to show a workspace file (tool card / FilesChanged click). */
  | { type: "openFile"; path: string; line?: number; endLine?: number }
  /** Side-by-side diff for an approval preview or a proposed write. */
  | { type: "openDiff"; title: string; path: string | null; original: string; modified: string }
  | { type: "updater"; status: UpdaterStatus }
  | { type: "systemTheme"; dark: boolean }
  /** Menu / tray / global shortcut relayed to the renderer. */
  | { type: "command"; command: DesktopCommand };

export type DesktopCommand = "newTask" | "palette" | "settings" | "toggleSidebar" | "togglePanel" | "usage" | "mcp" | "wizard";

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

type BaseFieldType = "string" | "number" | "object" | "boolean" | "array";
/** Optional fields use a trailing `?` (e.g. `boolean?` = boolean or omitted). */
type FieldType = BaseFieldType | `${BaseFieldType}?` | "string|null";
type Schema = Record<string, FieldType>;

const SCHEMAS: Record<InvokeMethod, Schema> = {
  "app:info": {},
  "workspace:state": {},
  "workspace:pick": {},
  "workspace:open": { path: "string" },
  "workspace:remove": { path: "string" },
  "workspace:reorder": { paths: "array" },
  "workspace:setToolDefaults": { path: "string", defaultSkills: "array?", defaultConnectors: "array?" },
  "session:setToolSelection": { path: "string", sessionRootRunId: "string", skills: "array?", connectors: "array?" },
  "session:migrateToolSelection": {
    path: "string",
    fromSessionRootRunId: "string",
    toSessionRootRunId: "string",
  },
  "runs:list": {},
  "runs:dismiss": { workspaceRoot: "string", sessionRootRunId: "string" },
  "runs:open": { runId: "string", workspaceRoot: "string" },
  "files:search": { query: "string", limit: "number" },
  "files:tree": { dir: "string" },
  "files:read": { path: "string" },
  "files:readBlob": { path: "string" },
  "files:write": { path: "string", content: "string" },
  "files:savePaste": { items: "array" },
  "files:openExternal": { path: "string" },
  "files:revealInFolder": { path: "string" },
  "settings:get": {},
  "settings:set": { settings: "object" },
  "secrets:status": {},
  "secrets:setApiKey": { apiKey: "string" },
  "secrets:setModelApiKey": { modelId: "string", apiKey: "string" },
  "secrets:modelKeyStatus": { modelIds: "array" },
  "daemon:connection": {},
  "daemon:restart": {},
  "daemon:reconnect": {},
  "daemon:tools": {},
  "daemon:indexStatus": {},
  "daemon:rebuildIndex": {},
  "terminal:create": { cols: "number", rows: "number" },
  "terminal:write": { id: "string", data: "string" },
  "terminal:resize": { id: "string", cols: "number", rows: "number" },
  "terminal:kill": { id: "string" },
  "complete:request": { path: "string", line: "number", column: "number", prefix: "string", suffix: "string" },
  "editor:context": { editor: "object" },
  "session:setMode": { mode: "string" },
  "updater:check": {},
  "updater:install": {},
  "shell:openExternal": { url: "string" },
  "model:probe": { request: "object" },
  "models:catalog": {},
  "usage:report": { query: "object" },
  "mcp:list": {},
  "mcp:reload": { name: "string" },
  "mcp:config": {},
  "mcp:addServer": { form: "object" },
  "mcp:removeServer": { name: "string" },
  "mcp:customList": {},
  "mcp:customSave": { text: "string" },
  "mcp:customDelete": { name: "string" },
  "shell:openPath": { path: "string" },
  "agent:focus": { workspace: "string" },
  "skills:list": {},
  "skills:market": { refresh: "boolean?" },
  "skills:install": { id: "string", scope: "string", workspaces: "array?" },
  "skills:uninstall": { name: "string" },
  "skills:toggle": { name: "string", scope: "string", enabled: "boolean" },
  "skills:save": { text: "string", scope: "string" },
  "skills:read": { name: "string", scope: "string" },
  "skills:delete": { name: "string", scope: "string" },
  "skills:pickUpload": {},
  "skills:upload": { sourcePath: "string", scope: "string" },
  "plugins:market": { refresh: "boolean?" },
  "plugins:list": {},
  "plugins:install": { id: "string" },
  "plugins:enable": { id: "string" },
  "plugins:disable": { id: "string" },
  "plugins:uninstall": { id: "string" },
  "plugins:pickInstall": {},
  "plugins:installPath": { sourcePath: "string" },
  "plugins:runtime": {},
  "experts:list": {},
  "experts:setActive": { id: "string|null" },
};

const USAGE_GROUPS: readonly UsageGroupBy[] = ["day", "model"];
const WIRE_PROVIDERS = ["openai_compatible", "anthropic"];

/** Nested payloads are checked field by field: the main process must not trust a renderer-supplied shape. */
function validNested(method: InvokeMethod, p: Record<string, unknown>): boolean {
  switch (method) {
    case "model:probe": {
      const r = p.request as Record<string, unknown>;
      return WIRE_PROVIDERS.includes(r.provider as string) && typeof r.baseUrl === "string" && typeof r.apiKey === "string" && typeof r.modelId === "string";
    }
    case "usage:report": {
      const q = p.query as Record<string, unknown>;
      return (
        USAGE_GROUPS.includes(q.groupBy as UsageGroupBy) &&
        typeof q.workspaceRoot === "string" &&
        typeof q.sinceMs === "number" &&
        Number.isFinite(q.sinceMs) &&
        typeof q.untilMs === "number" &&
        Number.isFinite(q.untilMs)
      );
    }
    case "mcp:addServer": {
      const f = p.form as Record<string, unknown>;
      return (
        typeof f.name === "string" &&
        typeof f.command === "string" &&
        Array.isArray(f.args) &&
        f.args.every((a) => typeof a === "string") &&
        f.env !== null &&
        typeof f.env === "object" &&
        Object.values(f.env as Record<string, unknown>).every((v) => typeof v === "string") &&
        f.headers !== null &&
        typeof f.headers === "object" &&
        Object.values(f.headers as Record<string, unknown>).every((v) => typeof v === "string") &&
        ["execute", "write", "read_only"].includes(f.kind as string) &&
        typeof f.trust_annotations === "boolean" &&
        typeof f.timeout_ms === "number" &&
        ["stdio", "http"].includes(f.transport as string) &&
        typeof f.url === "string"
      );
    }
    case "mcp:customSave": {
      if (typeof p.text !== "string") return false;
      if (p.previousName === undefined) return true;
      return typeof p.previousName === "string";
    }
    case "files:savePaste": {
      if (!Array.isArray(p.items) || p.items.length === 0 || p.items.length > 20) return false;
      return p.items.every((raw) => {
        if (raw === null || typeof raw !== "object") return false;
        const item = raw as Record<string, unknown>;
        if (typeof item.name !== "string" || typeof item.mimeType !== "string") return false;
        if (typeof item.dataBase64 !== "string" || typeof item.sourcePath !== "string") return false;
        if (item.dataBase64.length > 22_000_000) return false;
        return true;
      });
    }
    case "skills:save": {
      if (typeof p.text !== "string" || p.text.length > 512_000) return false;
      if (!["global", "workspace"].includes(p.scope as string)) return false;
      if (p.previousName === undefined) return true;
      return typeof p.previousName === "string";
    }
    case "skills:toggle":
    case "skills:delete":
    case "skills:read":
      return (
        typeof p.name === "string" &&
        ["global", "workspace"].includes(p.scope as string) &&
        (method !== "skills:toggle" || typeof p.enabled === "boolean")
      );
    case "skills:upload":
      return typeof p.sourcePath === "string" && ["global", "workspace"].includes(p.scope as string);
    case "skills:install":
      return (
        typeof p.id === "string" &&
        ["global", "workspace"].includes(p.scope as string) &&
        (p.workspaces === undefined ||
          (Array.isArray(p.workspaces) &&
            p.workspaces.length > 0 &&
            p.workspaces.length <= 64 &&
            p.workspaces.every((w) => typeof w === "string" && w.length > 0 && w.length < 1024)))
      );
    case "skills:uninstall":
      return typeof p.name === "string";
    default:
      return true;
  }
}

const UI_MODES: readonly UiMode[] = ["ask", "auto", "readonly", "plan"];

export function isInvokeMethod(v: unknown): v is InvokeMethod {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(SCHEMAS, v);
}

function matches(value: unknown, t: FieldType): boolean {
  if (t === "string|null") return value === null || typeof value === "string";
  const optional = t.endsWith("?");
  const base = (optional ? t.slice(0, -1) : t) as BaseFieldType;
  if (optional && value === undefined) return true;
  switch (base) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    default:
      return false;
  }
}

/** Validate an incoming request envelope; null when the method is unknown or a declared field has the wrong type. */
export function decodeInvokeRequest(raw: unknown): InvokeRequest | null {
  if (raw === null || typeof raw !== "object") return null;
  const { method, params } = raw as { method?: unknown; params?: unknown };
  if (!isInvokeMethod(method)) return null;
  if (params === null || typeof params !== "object" || Array.isArray(params)) return null;
  const schema = SCHEMAS[method];
  const p = params as Record<string, unknown>;
  for (const [field, t] of Object.entries(schema)) {
    if (!matches(p[field], t)) return null;
  }
  if (method === "session:setMode" && !UI_MODES.includes((p as { mode: UiMode }).mode)) return null;
  if (method === "shell:openExternal" && !/^https?:\/\//.test((p as { url: string }).url)) return null;
  if (!validNested(method, p)) return null;
  return { method, params: params as InvokeParams<typeof method> } as InvokeRequest;
}

const DESKTOP_EVENT_TYPES: ReadonlySet<DesktopEvent["type"]> = new Set([
  "workspace",
  "settings",
  "terminal:data",
  "terminal:exit",
  "openFile",
  "openDiff",
  "updater",
  "systemTheme",
  "command",
]);

/** Renderer-side guard for pushed events (shape checks are minimal: the main process is trusted, the check catches version skew). */
export function decodeDesktopEvent(raw: unknown): DesktopEvent | null {
  if (raw === null || typeof raw !== "object") return null;
  const type = (raw as { type?: unknown }).type;
  if (typeof type !== "string" || !DESKTOP_EVENT_TYPES.has(type as DesktopEvent["type"])) return null;
  return raw as DesktopEvent;
}
