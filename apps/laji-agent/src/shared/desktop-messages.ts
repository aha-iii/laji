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
import type { MemoryOpRow } from "@laji/client-core/shared/memory-ops-log";
import type { SendModelVerdict } from "@laji/client-core/shared/models";
import type {
  DaemonModelCatalog,
  IndexStatusResponseProto,
  ListToolsResponseProto,
  LogoutMcpServerResponseProto,
  McpServerStatusProto,
  ReloadMcpServerResponseProto,
} from "@laji/client-core/shared/protocol";

import type { ExpertAuthor, LocalizedText } from "./expert-format";
import type { McpServerForm } from "./mcp-config";
import type { ModelProbeRequest, ModelProbeResult } from "./providers";
import type { RunListEntry } from "./run-list";
import type { SkinPackCard, SkinWallpaperDto } from "./skin-pack";
import type { DesktopSettings } from "./settings";
import type { RecentWorkspace, WorkspaceSession } from "./state";
import type { StudioModelConfig } from "./studio-models";
import type { WorkbenchModelsFile } from "./workbench-models";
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

export interface MemoryFileSection {
  id: "project" | "global";
  path: string;
  text: string | null;
}

export interface SessionMemoryRow {
  sessionRootRunId: string;
  title: string;
  status: string;
  outcomeExcerpt: string;
  turnCount: number;
  updatedAtMs: number;
  filesChanged: string[];
}

export interface MemoryInjectionInfo {
  markdownMemoryTokens: number;
  sessionMemoryTokens: number;
  sessionMemoryMaxSessions: number;
}

export interface MemoryView {
  sections: MemoryFileSection[];
  sessionSummaries: SessionMemoryRow[];
  stateDbPath: string | null;
  injection: MemoryInjectionInfo;
  /** 当前 session 的记忆操作审计（为何记住 / 为何被拒 / 注入了什么）。 */
  ops: MemoryOpRow[];
  /** 审计 JSONL 路径；`null` = 该 session 还没有记录。 */
  opsPath: string | null;
}

/** One structured entry from the memory store (Settings → 记忆). */
export interface MemoryEntryView {
  id: string;
  content: string;
  /** user_confirmed | user_said | tool_result | session_digest | inferred. */
  source: string;
  confidence: number;
  createdAtMs: number;
  /** Old entry id this one replaced (empty = new entry). */
  supersedes: string;
  toolName?: string;
  toolCallId?: string;
}

export interface MemoryEntriesView {
  /** False = daemon too old / offline: UI falls back to the read-only markdown view. */
  available: boolean;
  workspaceId: string;
  /** `.laji/memory.md` — the store's one-way export view, for display only. */
  markdownPath: string;
  /** mens0_embedded | legacy. */
  backend: string;
  entries: MemoryEntryView[];
}

export interface MemoryWriteResult {
  ok: boolean;
  /** appended | duplicate | rejected | conflict. */
  outcome: string;
  entryId: string;
  reason: string;
}

/**
 * 一条挂起待裁决的候选事实（belief defer 队列）。
 *
 * 仲裁器判不了「这条新内容该强化还是该取代既有条目」，于是挂起等人类裁决；每一条都是只有
 * 用户能回答的问题：采纳候选（取代冲突条目）还是维持现状。
 */
export interface MemoryDeferView {
  id: string;
  /** 候选正文（单行）。 */
  candidateContent: string;
  /** 将被取代的既有条目 id；空 = 当时没定位到具体条目。 */
  conflictsWithId: string;
  /** 该条目的当前正文，供对照裁决；空 = 已不存在。 */
  conflictsWithContent: string;
  /** 仲裁器给出的可读理由。 */
  reason: string;
  createdAtMs: number;
}

export interface MemoryDefersView {
  /** false = daemon 不支持该 RPC（旧版）或离线：卡片不显示，而不是报错。 */
  available: boolean;
  workspaceId: string;
  defers: MemoryDeferView[];
}

export interface UserRulesFileEntry {
  name: string;
  path: string;
  text: string | null;
}

export interface UserRulesFileSection {
  id: "workspace" | "global";
  dir: string;
  defaultFile: string;
  files: UserRulesFileEntry[];
}

export interface UserRulesView {
  sections: UserRulesFileSection[];
}

export interface AppInfo {
  version: string;
  electron: string;
  platform: PlatformName;
  /** `app.isPackaged`. */
  packaged: boolean;
  /** Vite / laji-dev mirror — Developer menu + reload IPC (not NSIS/portable install). */
  devShell: boolean;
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
  experts: string[];
}

export interface WorkspaceState {
  current: RecentWorkspace | null;
  recent: RecentWorkspace[];
  session: WorkspaceSession | null;
  /** Per-workspace bound skills/MCP for sidebar badges and composer seeding. */
  toolDefaultsByPath: Record<string, WorkspaceToolDefaultsView>;
  /** Per-workspace sidebar task rename map (session root run id → label). */
  taskTitlesByPath: Record<string, Record<string, string>>;
  /** Per-workspace pinned sidebar session root run ids (sorted to the top). */
  pinnedTaskIdsByPath: Record<string, string[]>;
  /** Per-workspace archived sidebar session root run ids (hidden from the list). */
  archivedTaskIdsByPath?: Record<string, string[]>;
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
  sourcePath: string;}

export interface SavedPasteItem {
  /** Workspace-relative path (`/` separated). */
  path: string;
  name: string;
  mimeType: string;
  binary: boolean;
}

/** 拖入的文件夹不是附件：它们作为绝对路径返回，由渲染层打开成工作区。 */
export interface SavePasteResult {
  items: SavedPasteItem[];
  directories: string[];
}

export interface TerminalProfileView {
  id: string;
  label: string;
}

export interface TerminalProfilesView {
  profiles: TerminalProfileView[];
  defaultProfileId: string;
}

export type TerminalCreateResult =
  | { ok: true; id: string; shell: string; profileId: string }
  | { ok: false; error: string; hint: string };

/** Source Control sidebar (`git status --porcelain`). */
export interface GitStatusView {
  isRepo: boolean;
  branch: string | null;
  changes: Array<{ path: string; status: string }>;
  /** The status read failed — `changes` is empty because it is unknown, not because
   *  the tree is clean. Rendered instead of "no changes to commit". */
  error?: string;
}

/** Topbar branch chip: the current branch (and in-progress operation) without
 *  pulling a log page — a full `git:log` costs six git spawns. */
export interface GitBranchView {
  isRepo: boolean;
  branch: string | null;
  operation: { kind: "rebase" | "merge" | "cherry-pick" | "revert"; label: string } | null;
  headTags: string[];
}

/** One changed file inside a commit (Git tool window). */
export interface GitCommitFileView {
  /** Single-letter status: A/M/D/R/C… */
  status: string;
  path: string;
}

export interface GitCommitEntryView {
  hash: string;
  short: string;
  author: string;
  /** ISO-8601 author date. */
  date: string;
  /** Branch / tag decorations on this commit. */
  refs: string[];
  subject: string;
  files: GitCommitFileView[];
  /** True when the commit exists only locally (not reachable from any remote branch). */
  unpushed?: boolean;
}

/** IDEA's "Compare with '<current>'" result: the two differing commit sets. */
export interface GitCompareView {
  ok: boolean;
  error?: string;
  /** Current branch name; null on a detached HEAD (HEAD still compared). */
  current: string | null;
  ref: string;
  /** Commits reachable from `ref` only. */
  onlyRef: GitCommitEntryView[];
  /** Commits reachable from HEAD only. */
  onlyCurrent: GitCommitEntryView[];
}

/** Commit history + branches for the Git tool window. */
export interface GitLogView {
  isRepo: boolean;
  branch: string | null;
  /** In-progress rebase/merge/cherry-pick/revert — the branch chip says "Rebasing x"
   *  instead of "no branch" (IDEA names the operation while HEAD is detached). */
  operation?: { kind: "rebase" | "merge" | "cherry-pick" | "revert"; label: string } | null;
  localBranches: string[];
  remoteBranches: string[];
  /** Tag names (short) — the log tree's own Tags section. */
  tags: string[];
  /** Tags pointing at HEAD — set only on a detached HEAD (tag checkout). */
  headTags?: string[];
  /** branch → commits ahead of its upstream (the ↑ badge). */
  aheadCount: Record<string, number>;
  commits: GitCommitEntryView[];
}

export interface GitCommitResultView {
  ok: boolean;
  /** git's own stderr when the commit failed (nothing staged, missing identity, hooks…). */
  error?: string;
  hash?: string;
  short?: string;
  /** Ticked paths dropped because they vanished from disk and index before the commit. */
  skipped?: string[];
}

export interface GitPushResultView {
  ok: boolean;
  /** git's own stderr when the push failed (no upstream, rejected, credentials…). */
  error?: string;
}

/** Outcome of one Git tool window mutation (checkout / merge / cherry-pick / …). */
export interface GitMutationResultView {
  ok: boolean;
  /** git's own stderr when the operation failed (conflict, bad ref, unmerged branch…). */
  error?: string;
  /** Pre-operation HEAD (squash) — the UI's Undo restores it via git:undoSquash. */
  undoHead?: string;
  /** Checkout only: the local branch HEAD actually moved to (remote ref → short-named local). */
  checkedOut?: string;
  /** Checkout only: true when a tracking branch was newly created for a remote ref. */
  created?: boolean;
}

/** Two sides of one file for the diff editor. */
export interface GitDiffView {
  original: string;
  modified: string;
  /** The target side is gone (deleted file / created-then-removed). */
  missing?: boolean;
  /** Contains NUL bytes — render the binary placeholder instead of text. */
  binary?: boolean;
}

export interface ToolsView {
  tools: ListToolsResponseProto["tools"];
  mcpServers: ListToolsResponseProto["mcp_servers"];
}

export type IndexView = { kind: "status"; status: IndexStatusResponseProto } | { kind: "unsupported" } | { kind: "error"; detail: string };

export type UpdaterStatus =
  | { state: "disabled"; reason: string }
  | { state: "checking" }
  | { state: "none" }
  /** 发现新版本、尚未开始下载：autoDownload 为 false，等用户点「下载」。totalBytes 来自清单，可能缺失。 */
  | { state: "available"; version: string; totalBytes?: number }
  /** 下载中；percent 为 0-100，其余三个字段供侧栏条显示速度与剩余时间。 */
  | { state: "downloading"; version: string; percent: number; bytesPerSecond: number; transferred: number; total: number }
  /** 用户按了「暂停」：已下的块与状态文件留在 pending/ 里，继续时从断点接着下。 */
  | { state: "paused"; version: string; percent: number; transferred: number; total: number }
  | { state: "downloaded"; version: string }
  /** 失败；transferred 为失败前已落盘字节数（未知则缺省），只用于展示，不承诺续传。
   *  code === "signature" 表示包已下完但被 Squirrel.Mac 签名校验拒收，重试无意义，需手动重装。 */
  | { state: "error"; detail: string; transferred?: number; code?: "signature" };

/** 官方公告（`/laji/announcements.json`）：通知中心「官方消息」页签的唯一真实来源。
 *  服务端只放静态 JSON，客户端不需要任何凭据。 */
export interface AnnouncementItem {
  /** 稳定标识（建议用发布日期 + 版本号）；客户端靠它去重，同 id 永不重复播报。 */
  id: string;
  title: string;
  /** 正文，可多行（首行做标题、其余进详情），也允许与服务端标题重合。 */
  body?: string;
  level?: "info" | "warning" | "success";
  /** 点「查看详情」打开的地址；只接受 http(s)。 */
  url?: string;
  /** ISO 时间，仅当展示用；缺失不影响播报。 */
  publishedAt?: string;
}

/** 拉公告的结果。`ok:false` 是正常情形（旧部署没有这个文件），调用方静默跳过。 */
export interface AnnouncementsResult {
  ok: boolean;
  items: AnnouncementItem[];
  reason?: "network" | "http" | "parse";
}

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
  /** Document saves only: names whose entry changed or was added (removals are not listed). */
  changedNames?: string[];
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
export type SkillSource = "market" | "custom" | "workspace" | "expert";

export interface SkillCard {
  name: string;
  description: string;
  /** Optional localized `description` variants (SKILL.md `description_i18n`). */
  descriptionI18n?: Record<string, string>;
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
  /** Which SkillHub source this row came from (source name, undefined = bundled). */
  source?: string;
}

export interface SkillMarketView {
  root: string;
  /** Primary catalog source kind after merge. */
  catalog: "bundled" | "remote" | "mixed";
  remote: SkillHubRemoteStatus;
  skills: SkillMarketEntry[];
}

/** Payload files a skill pack ships, grouped the way the detail sheet presents them. */
export interface SkillPackContents {
  references: string[];
  scripts: string[];
  assets: string[];
}

export interface SkillHubRemoteStatus {
  /** Resolved catalog URL (file:// or https://) of the first (highest-priority) source. */
  url: string;
  ok: boolean;
  fetchedAt: string | null;
  fromCache: boolean;
  error: string | null;
  skillCount: number;
  /** Per-source breakdown when multiple sources are configured. */
  sources?: SkillHubSourceStatus[];
}

/** One registered SkillHub source (user-managed via the sources dialog). */
export interface SkillHubSource {
  name: string;
  /** index.json URL: https:// or file:/// for a pure-local directory source. */
  url: string;
  enabled: boolean;
  /** Official built-in source — implicit, not stored in sources.json. */
  builtin?: boolean;
}

/** Load outcome of one source. */
export interface SkillHubSourceStatus {
  name: string;
  url: string;
  ok: boolean;
  fromCache: boolean;
  error: string | null;
  skillCount: number;
  fetchedAt: string | null;
}

/** Result of the one-click "sync everything local" run. */
export interface SkillHubSyncResult {
  total: number;
  ok: number;
  failed: { id: string; error: string }[];
}

export type PluginTrustLevel = "L0" | "L1" | "L2" | "L3";

/** 详情弹窗变更日志页签的发布信息（懒加载，失败为 null）。 */
export interface PluginReleaseInfo {
  downloads: number;
  notes: string;
  url: string;
}

export interface PluginMarketEntry {
  id: string;
  name: string;
  description: string;
  category: string;
  version: string;
  kind: string[];
  trust: PluginTrustLevel;
  featured: boolean;
  /** Pinned position in the market list (lower first); absent = featured-then-name. */
  order?: number;
  publisher: string;
  permissions: string[];
  catalog: "bundled" | "remote";
  /** Which market source this row came from (source name, undefined = built-in pack). */
  source?: string;
  dir: string;
  downloads: number;
  homepage: string;
  /** Topic tags from the source itself (DSH `keywords` / AstrBot `tags`). */
  keywords?: string[];
  /** GitHub stars — only the DSH index reports them. */
  stars?: number;
  /** 安装包大小（字节）。PluginHub release 行在发布时已知，其它来源多半没有。 */
  size?: number;
  /** 该行的最后更新日期（YYYY-MM-DD，来自 catalog 源本身）。 */
  updated?: string;
  /** release 型安装计划：变更日志页签懒加载发布信息用。 */
  release?: { owner: string; repo: string; tag: string; asset: string };
  /** 市场卡片的媒体预览：repo 托管 URL（与 catalog 同源 CDN）。详情弹窗展开全部。 */
  preview?: { image?: string; video?: string; images?: string[]; videos?: string[] };
  /**
   * Whether Laji can actually install this row: bundled packs always can, and
   * external rows can when the index points at a downloadable GitHub repo whose
   * tree carries SKILL.md folders. Rows without a source stay browse-only.
   */
  installable?: boolean;
  /** Row belongs to another agent runtime (AstrBot's Python plugins): listed, never installable. */
  botRuntime?: boolean;
  /**
   * Why a previous install/probe of this row failed for good ("dsh-runtime",
   * "bot-runtime", "no-skills"). Present = the repo carries nothing Laji can
   * run, so the market greys the row out instead of offering install again.
   */
  unavailableKind?: "dsh-runtime" | "bot-runtime" | "no-skills" | "no-build";
  unavailableReason?: string;
}

/** Outcome of one pre-flight check (`plugins:probe`) for a market row. */
export interface PluginProbeResult {
  id: string;
  /** True = the package converts into a pack Laji can actually use. */
  ok: boolean;
  /** Number of skills that would be installed. */
  skills?: number;
  /** 1 when the repo is a theme plugin converted into a Laji skin pack. */
  skins?: number;
  /** 1 when the package is a client-side UI plugin converted into a web extension. */
  web?: number;
  /** 桥接包暴露的工具数（>0 = 装上以后模型工具箱会多出这么多只）。 */
  bridge?: number;
  /** Present when `ok` is false and the cause is permanent (not a network error). */
  kind?: PluginMarketEntry["unavailableKind"];
  reason?: string;
}

/**
 * An installed client-side UI plugin (DSH widget / pet / background), served to
 * the renderer over `laji-plugin://`. The renderer loads `url` as a script and
 * then, for `moduleLoader` entries, starts the module the script registered.
 */
export interface WebExtensionDto {
  id: string;
  name: string;
  version: string;
  /** `laji-plugin://<id>/<entry>` — already CSP-approved for `script-src`. */
  url: string;
  loader: "moduleLoader" | "classic";
  /** Pack-relative dir the script resolves `./asset.png` against. */
  assetsDir: string;
}
export interface PluginHubSource {
  name: string;
  /** index.json URL: https:// or file:/// for a pure-local directory source. */
  url: string;
  enabled: boolean;
  /** Official built-in source — implicit, not stored in sources.json. */
  builtin?: boolean;
}

/** Load outcome of one plugin market source. */
export interface PluginHubSourceStatus {
  name: string;
  url: string;
  ok: boolean;
  fromCache: boolean;
  error: string | null;
  pluginCount: number;
  fetchedAt: string | null;
}

export interface PluginHubRemoteStatus {
  url: string;
  ok: boolean;
  fetchedAt: string | null;
  fromCache: boolean;
  error: string | null;
  pluginCount: number;
  /** Per-source breakdown when multiple sources are configured. */
  sources?: PluginHubSourceStatus[];
}

export interface PluginMarketView {
  catalog: "bundled" | "remote" | "mixed";
  remote: PluginHubRemoteStatus;
  plugins: PluginMarketEntry[];
}

/**
 * 创意工坊一页市场数据的查询。筛选、计数、排序全在主进程做：外部市场合并后有一万多条，
 * 把整包塞给渲染进程正是打开工坊要等好几秒的原因。
 */
export interface PluginMarketQuery {
  /** 跳过 TTL 缓存、重新拉每个源。 */
  refresh?: boolean;
  /** 在 id / name / description / publisher 上做子串匹配。 */
  query?: string;
  /** 源名；"PluginHub" 是内置包那一栏，null = 全部源。 */
  source?: string | null;
  /** 分类键；null = 全部分类。 */
  category?: string | null;
  /** 1 起算的页码。 */
  page?: number;
  pageSize?: number;
}

/** 一个分面（分类 chip 或左侧源行）及其行数。 */
export interface PluginMarketFacet {
  key: string;
  count: number;
}

export interface PluginMarketSourceFacet extends PluginMarketFacet {
  /** 该源的加载结论；内置包那一栏没有独立源，为 null。 */
  status: PluginHubSourceStatus | null;
}

/** 市场的一页：渲染进程只持有这一页，不再持有整份目录。 */
export interface PluginMarketPageView {
  catalog: PluginMarketView["catalog"];
  remote: PluginMarketView["remote"];
  /** 只有当前页的行。 */
  plugins: PluginMarketEntry[];
  /** query ∩ source ∩ category 的行数。 */
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
  /** query ∩ source 范围内的分类分面（分类筛选本身不计入）。 */
  categories: PluginMarketFacet[];
  /** query 范围内每个源的分面（源 / 分类筛选本身不计入）。 */
  sources: PluginMarketSourceFacet[];
  /** query ∩ source 的行数，分类筛选之前——「全部分类」chip 上的数字。 */
  scopedTotal: number;
  /** query 命中、不分源的行数——左侧「全部源」行上的数字。 */
  queryTotal: number;
  /** 合并后目录的总行数，与筛选无关。 */
  marketTotal: number;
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
  /** Titles of `[[contributions.workbench]]` entries (empty when it injects no UI). */
  workbenchTitles: string[];
  /** 插件声明的皮肤 id（可多），空 = 与皮肤无关。 */
  workbenchSkins?: string[];
  /** Host approved injecting this plugin's client module into the renderer. */
  workbenchTrusted?: boolean;
  contextLayerCount: number;
  expertCount: number;
  /** `[[contributions.intro]]` 条数：非零 = 这个插件带来启动动画。 */
  introCount: number;
  /**
   * 桥接包暴露的工具名（非空 = 模型工具箱里多了这几只）。
   * 它们不从 `[[contributions.tools]]` 来，而是桥在运行时从插件 `index.js` 里
   * 收上来的，所以单独一个字段，卡片上直接报名字。
   */
  bridgeTools?: string[];
  /** 内嵌的独立客户端产物（可脱离宿主启动）；空或缺省 = 无。 */
  standalone?: { id: string; name: string; executable: string; icon?: string }[];
  /** 逐条贡献明细（名称 + 一句话说明），详情页据此列出「它带来什么」。 */
  items: PluginContributionItem[];
  /**
   * 运行时结论：这个界面插件在渲染层加载失败过。存在 = 装了但没跑起来，
   * 「已安装」和「生效」不是一回事，卡片必须把差别说出来。
   */
  runtime?: { state: "failed"; reason: string };
}

/** 插件贡献的类别，与 manifests 的 `[[contributions.*]]` 一一对应。 */
export type PluginContributionKind =
  | "skill"
  | "rule"
  | "mcp"
  | "tool"
  | "expert"
  | "contextLayer"
  | "workbench"
  | "skin"
  | "intro"
  | "app";

export interface PluginContributionItem {
  kind: PluginContributionKind;
  /** 展示名：技能/专家的 frontmatter name，规则取文件名，MCP 取 server 名。 */
  name: string;
  /** 一句话说明（读不到时为空串，UI 用兜底文案）。 */
  description: string;
  /** 来源标识：包内相对路径、MCP transport 或 workbench 入口，详情页与读取都靠它。 */
  ref: string;
}

/** 详情页点开一条贡献后要显示的东西。 */
export interface PluginContributionDetail {
  /** 弹框大标题：技能名 / 连接器名。 */
  title: string;
  /** 副标题行：类别 + 来源（包内相对路径或 transport）。 */
  meta: string[];
  /** 正文——技能/规则是原文 markdown，连接器是展开后的启动配置（```json 块）。 */
  body: string;
}

export interface PluginListView {
  installRoot: string;
  registryPath: string;
  plugins: PluginCard[];
}

/**
 * An enabled plugin that injects a client module into the renderer (a DSH-style
 * browser-side plugin). `url` is a `laji-plugin://` URL the renderer imports.
 */
export interface VisualPluginDto {
  /** Plugin id (registry key), also the URL host. */
  id: string;
  /** Human label from `[[contributions.workbench]] title`. */
  title: string;
  /** `laji-plugin://<id>/<entry>` — the client entry module. */
  url: string;
  /**
   * 注入时记录下来的皮肤 id；只有该皮肤激活才加载。
   * `null` = 旧版本授权 / 未记录，仍按全局生效。
   */
  skin: string | null;
}

export interface PluginActionResult {
  id: string;
  enabled: boolean;
  needsRestart: boolean;
  /**
   * 该插件声明的皮肤（安装 = 应切换到它；卸载 = 它是该插件绑定的皮肤，调用方据此回落默认）。
   * null / 未给出 = 与皮肤无关。
   */
  skin?: string | null;
  /**
   * 卸载时目录没能删掉（Windows 下还有进程把它当工作目录）：文件留着、插件已从注册表移除，
   * 重装/重启后会被覆盖。仅用于日志与排查。
   */
  leftoverPath?: string;
  leftoverError?: string;
  /**
   * 启用时只做检测（`installDeps:false`），依赖没备齐就如实回话。
   * 只在 `ok === false` 时出现：界面据此给「安装依赖」入口，而不是替用户静默下载。
   */
  deps?: { ok: boolean; notes: string[]; error?: string };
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
    /** 启动动画贡献条数；daemon 目前不回传，缺失时按 0 算。 */
    introCount?: number;
  }>;
}

export interface ExpertListView {
  expertsDir: string;
  registryPath: string;
  /** Enabled expert ids (multi-select); agentd injects catalog for the model. */
  enabledIds: string[];
  /** @deprecated First enabled id; kept for legacy UI. */
  activeId: string | null;
  experts: ExpertCard[];
  /**
   * id → display label for stream UI (subagent delegate cards, wait rows).
   * Includes hidden team member files: member id → 「姓名 · 职业」.
   */
  displayNames?: Record<string, string>;
  /** Team member id → owning team display label (e.g. 「software-engineer」 → 「软件开发团队」). */
  memberTeams?: Record<string, string>;
}

/** Roster entry shown on team cards / detail sheets. */
export interface TeamMemberCard {
  id: string;
  name: string;
  /** Localized display names keyed by locale; base `name` stays canonical. */
  name_i18n?: Record<string, string>;
  profession: string;
  /** Localized role titles keyed by locale; base `profession` stays canonical. */
  profession_i18n?: Record<string, string>;
  role: "lead" | "member";
  /** Data URI (`data:image/...;base64,...`) when the pack ships a member avatar. */
  avatar?: string;
}

/** Quality gate on a route step, with defaults already resolved by the parser. */
export interface TeamGateCard {
  /** Member id whose output is inspected; omitted = whole-route check. */
  after?: string;
  /** Acceptance criteria. */
  require: string[];
  /** Rejection policy. */
  onFail: "retry" | "escalate" | "abort";
  /** Retry ceiling; only meaningful when `onFail === "retry"`. */
  maxRounds?: number;
}

/** SOP route shown on the team detail sheet. */
export interface TeamRouteCard {
  id: string;
  when: string;
  flow: string[];
  gates?: TeamGateCard[];
}

/** Team topology persisted alongside the installed expert files. */
export interface TeamSpec {
  lead: string;
  members: TeamMemberCard[];
  routes: TeamRouteCard[];
}

/**
 * One bundled skill shown on the detail sheet.
 *
 * The description comes from `SKILL.md` front matter (market: parsed at scan time; installed:
 * looked up in the skills catalog) so the card can say what the skill is for without the user
 * having to open the pack.
 */
export interface ExpertBundledSkill {
  name: string;
  description?: string;
  /** Optional localized `description` variants keyed by locale (SKILL.md `description_i18n`). */
  description_i18n?: Record<string, string>;
}

export interface ExpertCard {
  id: string;
  name: string;
  description: string;
  fileName: string;
  pluginPrefix: string;
  /** User-authored file in global experts dir (editable). */
  custom: boolean;
  active: boolean;
  /** `team` renders the card with a stacked roster; omitted = single expert. */
  kind?: "expert" | "team";
  /** Member count for team cards. */
  memberCount?: number;
  /** Lead member id for team cards. */
  lead?: string;
  /** Top-level hub grouping (开发 / 财经 / 日常工作 / 产品设计 / 游戏)。 */
  domain?: string;
  /** Localized `domain` labels, so an English UI shows "Development" rather than "开发". */
  domain_i18n?: Record<string, string>;
  /** Job title (single-role experts; on a team the lead's own title is used). */
  profession?: string;
  /** Localized `profession` variants, keyed by locale. */
  profession_i18n?: Record<string, string>;
  /** Author attribution shown on the detail sheet. */
  author?: ExpertAuthor;
  /** Hub tags; each entry may carry locale overrides. */
  tags?: LocalizedText[];
  /** Sample prompts; each entry may carry locale overrides. */
  prompts?: LocalizedText[];
  /** "Start with this" prompt offered on the detail sheet. */
  defaultPrompt?: string;
  /** Localized `defaultPrompt` variants, keyed by locale. */
  defaultPrompt_i18n?: Record<string, string>;
  /** Pack-relative `bin/` scripts; the detail sheet warns before these are ever run. */
  bundledBins?: string[];
  /** Installed avatar as a data URI (CSP-safe); absent = render the letter mark. */
  avatar?: string;
  /** Localized display names, keyed by locale. */
  name_i18n?: Record<string, string>;
  /** Localized descriptions, keyed by locale. */
  description_i18n?: Record<string, string>;
  /** Full roster, so locally-uploaded teams render the same sheet as market ones. */
  members?: TeamMemberCard[];
  /** SOP routes (with gates), so the sheet works without a market entry. */
  routes?: TeamRouteCard[];
  /** Skill names this expert installed into the global skills catalog. */
  bundledSkills?: ExpertBundledSkill[];
  /** Pack-level note on what `bundledBins` do (authored in metadata). */
  binNote?: string;
  /** Localized `binNote` variants keyed by locale. */
  binNote_i18n?: Record<string, string>;
  /** Number of files copied into the expert's assets folder. */
  assetCount?: number;
}

export interface ExpertSaveResult {
  id: string;
  path: string;
}

/** What the incoming pack's id currently collides with (`experts:precheckUpload`). */
export type ExpertIdConflict = "none" | "own" | "bundled-default" | "plugin";

export interface ExpertUploadPrecheck {
  id: string;
  name: string;
  kind: "expert" | "team";
  /**
   * `none` = free to install; `own` = overwrites a pack the user uploaded;
   * `bundled-default` = overwrites a seeded default expert (not auto-recoverable);
   * `plugin` = a plugin pack owns the id, upload will be rejected.
   */
  conflict: ExpertIdConflict;
  /**
   * Ids already claimed elsewhere (a team's members colliding with installed
   * experts / other teams' members; or a single expert's id owned by a member
   * file). Non-empty → upload is rejected with the list in the error.
   */
  idCollisions: string[];
}

export interface ExpertMarketEntry {
  id: string;
  name: string;
  description: string;
  category: string;
  path: string;
  catalog: "bundled" | "remote";
  version?: string;
  preset?: string;
  model?: string;
  tags?: LocalizedText[];
  prompts?: LocalizedText[];
  /** `team` renders the card with a stacked roster; omitted = single expert. */
  kind?: "expert" | "team";
  /** Resolved roster for team packs. */
  members?: TeamMemberCard[];
  /** SOP routes for team packs. */
  routes?: TeamRouteCard[];
  /** Optional popularity counter from metadata. */
  usageCount?: number;
  /** Top-level hub grouping (开发 / 财经 / 日常工作 / 产品设计 / 游戏)。 */
  domain?: string;
  /** Localized `domain` labels, so an English UI shows "Development" rather than "开发". */
  domain_i18n?: Record<string, string>;
  /** Job title (single-role experts; on a team the lead's own title is used). */
  profession?: string;
  /** Localized `profession` variants, keyed by locale. */
  profession_i18n?: Record<string, string>;
  /** Author attribution shown on the detail sheet. */
  author?: ExpertAuthor;
  /** "Start with this" prompt offered on the detail sheet. */
  defaultPrompt?: string;
  /** Localized `defaultPrompt` variants, keyed by locale. */
  defaultPrompt_i18n?: Record<string, string>;
  /** Pack-relative `bin/` scripts; the detail sheet warns before these are ever run. */
  bundledBins?: string[];
  /** Pack avatar as a data URI (CSP-safe); absent = render the letter mark. */
  avatar?: string;
  /** Localized display names, keyed by locale. */
  name_i18n?: Record<string, string>;
  /** Localized descriptions, keyed by locale. */
  description_i18n?: Record<string, string>;
  /** Skill names the pack ships under `skills/` (installed with the expert). */
  bundledSkills?: ExpertBundledSkill[];
  /** Pack-level note on what `bundledBins` do (authored in metadata). */
  binNote?: string;
  /** Localized `binNote` variants keyed by locale. */
  binNote_i18n?: Record<string, string>;
  /** Number of reference files the pack ships under `assets/`. */
  assetCount?: number;
}

export interface ExpertMarketView {
  root: string;
  catalog: "bundled" | "remote" | "mixed";
  experts: ExpertMarketEntry[];
}

/**
 * A shipped sample pack offered by 「下载模板」. Distinct from `ExpertMarketEntry`:
 * a template is never installable in place — it is copied out so the user can edit it.
 */
export interface ExpertTemplateCard {
  id: string;
  name: string;
  description: string;
  kind: "expert" | "team";
  memberCount: number;
  routeCount: number;
  gateCount: number;
  /** Ships `assets/` reference files. */
  hasAssets: boolean;
  /** Ships `bin/` scripts (executable once installed as a pack). */
  hasBins: boolean;
  /** Total files in the pack, so the card can hint at its weight. */
  fileCount: number;
}

export interface ExpertTemplatesDownload {
  /** Absolute path of the exported .zip (user-chosen via the save dialog). */
  file: string;
  /** Pack ids written into the archive. */
  packs: string[];
}

/** The user dismissed the save dialog; not an error, stay silent. */
export interface ExpertTemplatesCanceled {
  canceled: true;
}

/** 「下载模板」导出结果 —— 技能模板与专家模板同构：zip 路径 + 打进去的包 id。 */
export interface SkillTemplatesDownload {
  /** Absolute path of the exported .zip (user-chosen via the save dialog). */
  file: string;
  /** Pack ids written into the archive. */
  packs: string[];
}

/** 技能模板同样可能被用户取消；`null` 则代表这个构建里没有模板目录。 */
export interface SkillTemplatesCanceled {
  canceled: true;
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
  /** Open (or focus the existing) standalone Zaomeng AI client window. */
  "zaomeng:open": { params: Record<string, never>; result: null };
  "workspace:state": { params: Record<string, never>; result: WorkspaceState };
  /** Native directory dialog; null when dismissed. Opening is a separate step so the renderer can confirm. */
  "workspace:pick": { params: Record<string, never>; result: string | null };
  /**
   * Absolute path of the studio skin's own workspace folder, created on first call.
   * One folder per studio spec so each studio keeps its sessions apart.
   */
  "studio:space": { params: { specId: string }; result: string };
  /**
   * 造梦AI（工作室皮肤）自己的模型清单，存在 `Studio/<specId>/models.json`，
   * 与主 agent 的 setsings.json 无关。
   */
  "studio:models": { params: { specId: string }; result: StudioModelConfig };
  /** 写回清单；同时把 daemon 的 profile 段补成最新（含 key 推送）。 */
  "studio:models:save": { params: { specId: string; config: StudioModelConfig }; result: StudioModelConfig };
  /**
   * 工作台自己的模型池（生图 / 视频 / 文本三类共用一份清单，全局一份不按工作室分）。
   *
   * 与 `studio:models` 不是一回事：那份是给 daemon 的 profile 清单，只在对话里可用；
   * 工作台出图出片走主进程直连 provider，得按「用途」分开记。
   */
  "studio:wbModels": { params: Record<string, never>; result: WorkbenchModelsFile };
  "studio:wbModels:save": { params: { config: WorkbenchModelsFile }; result: WorkbenchModelsFile };
  "workspace:open": { params: { path: string }; result: WorkspaceState };
  "workspace:remove": { params: { path: string }; result: WorkspaceState };
  /** Sidebar drag reorder; workbench (if any) stays pinned first. */
  "workspace:reorder": { params: { paths: string[] }; result: WorkspaceState };
  /**
   * Show a sidebar space root in the OS file manager. Not restricted to the current workspace:
   * the sidebar also lists other spaces and worktree roots.
   */
  "workspace:revealInFolder": { params: { path: string }; result: boolean };
  /** Bind default skills / MCP connectors / experts for new tasks in a workspace. */
  "workspace:setToolDefaults": {
    params: {
      path: string;
      defaultSkills?: string[];
      defaultConnectors?: string[];
      defaultExperts?: string[];
    };
    result: WorkspaceState;
  };
  /** Persist composer skill/MCP/expert picks for one sidebar task (session root or draft id). */
  "session:setToolSelection": {
    params: {
      path: string;
      sessionRootRunId: string;
      skills?: string[];
      connectors?: string[];
      experts?: string[];
    };
    result: WorkspaceState;
  };
  /** Move saved tool picks from a draft row to the new session root after first send. */
  "session:migrateToolSelection": {
    params: { path: string; fromSessionRootRunId: string; toSessionRootRunId: string };
    result: WorkspaceState;
  };
  "session:setTaskTitle": {
    params: { path: string; sessionRootRunId: string; title: string };
    result: WorkspaceState;
  };
  /** Pin / unpin a sidebar task so it sorts above the other sessions in its workspace. */
  "session:setTaskPinned": {
    params: { path: string; sessionRootRunId: string; pinned: boolean };
    result: WorkspaceState;
  };
  /** Archive / unarchive a sidebar task: it leaves the list and lives in the「已归档」group. */
  "session:setTaskArchived": {
    params: { path: string; sessionRootRunId: string; archived: boolean };
    result: WorkspaceState;
  };
  /** Export session HTML after optionally opening the sidebar task in the main session. */
  "session:share": {
    params: { runId: string; workspaceRoot: string };
    result: null;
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
  /** Create an empty file or a directory inside the workspace (Project tree header → New). */
  "files:create": { params: { dir: string; name: string; kind: "file" | "dir" }; result: { path: string } };
  "files:read": { params: { path: string }; result: FileContent };
  /** Write text content back to an existing workspace file (Ctrl+S in the file panel / Editor window). */
  "files:write": { params: { path: string; content: string }; result: { path: string } };
  /** Read a workspace file as base64 for image previews (size-capped). */
  "files:readBlob": { params: { path: string }; result: FileBlobPreview | null };
  /** Save pasted / dropped clipboard files into `.laji/paste/` or reuse in-workspace paths. */
  "files:savePaste": { params: { items: SavePasteItemInput[] }; result: SavePasteResult };
  /**
   * 字节也读不到时的最后一条路：直接取系统粘贴板上的位图落成 PNG（企业微信 / 微信拷出来的
   * 截图只剩一个已删除的临时路径，但位图还在粘贴板上）。`null` = 粘贴板上没有位图。
   */
  "files:saveClipboardImage": { params: Record<string, never>; result: SavedPasteItem | null };
  /** 大文件的粘贴起点：主进程开临时文件，后续逐块追加，整个内容不进 IPC。 */
  "files:beginPasteUpload": { params: { name: string; mimeType: string }; result: { uploadId: string } };
  "files:appendPasteUpload": { params: { uploadId: string; dataBase64: string }; result: { receivedBytes: number } };
  /** 收尾：改名落进 `.laji/paste/`，返回与 `files:savePaste` 同形的附件。 */
  "files:finishPasteUpload": { params: { uploadId: string }; result: SavedPasteItem };
  /** 中途失败时清掉临时文件。 */
  "files:abortPasteUpload": { params: { uploadId: string }; result: boolean };
  "files:openExternal": { params: { path: string }; result: boolean };
  /** Open a workspace file in the system browser (`file:` URL). Caller should limit this to browser-viewable types. */
  "files:openInBrowser": { params: { path: string }; result: boolean };
  /** Absolute path inside the workspace, for copy-path. */
  "files:resolvePath": { params: { path: string }; result: string };
  /** Markdown references that resolve to real files in the active workspace. */
  "files:checkMarkdownLinks": {
    params: { workspaceRoot: string; paths: string[]; exact?: boolean };
    result: { reference: string; absolutePath: string }[];
  };
  /**
   * Subset of `paths` that is still a regular file on disk. Used to hide file-change rows whose
   * file was created and then deleted inside the same run (no diff base, nothing to open).
   *
   * `null` = at least one path resolves outside the current workspace (worktree, another space),
   * so nothing can be concluded from this call — callers must keep every row rather than hide them
   * all. An empty array is a real verdict: every path was checked and none is a file any more.
   */
  "files:existingPaths": { params: { paths: string[] }; result: string[] | null };
  "files:revealInFolder": { params: { path: string }; result: boolean };
  /** Native save-as for one workspace file; `canceled` when the user closes the dialog. */
  "files:saveAs": { params: { path: string }; result: { canceled: boolean; to: string } };
  /** Save chat code-fence content to a temp snippet file and open it (browser = default browser, external = system app, reveal = show it in the OS file manager). */
  "files:openSnippet": { params: { text: string; ext: string; mode: "browser" | "external" | "reveal" }; result: boolean };
  /**
   * 会话登记的外部目录（拖进来选「引用」的文件夹）：写进 `.laji/reference-dirs.json`。
   * 只读条目是读路径的附加根；`mode: "write"` 的条目同时进入写路径与沙箱可写根。
   * 返回真正落盘的列表。
   */
  "refs:get": { params: Record<string, never>; result: string[] };
  "refs:set": { params: { dirs: string[] }; result: string[] };
  /** 带读写模式的登记表：composer 的「可写目录」区用它。 */
  "refs:scopes": {
    params: Record<string, never>;
    result: Array<{ path: string; mode: "read" | "write" }>;
  };
  "refs:setScopes": {
    params: { entries: Array<{ path: string; mode: "read" | "write" }> };
    result: Array<{ path: string; mode: "read" | "write" }>;
  };
  /** Git working tree status for the Source Control sidebar. */
  "git:status": { params: Record<string, never>; result: GitStatusView };
  /** Just the topbar chip's answer (branch + in-progress operation), one git spawn. */
  "git:branch": { params: Record<string, never>; result: GitBranchView };
  /** Commit history + branch list for the Git tool window. `ref` walks that
   *  branch's history instead of HEAD (the log tab's branch filter). */
  "git:log": { params: { limit?: number; skip?: number; ref?: string }; result: GitLogView };
  /** Commit the ticked paths only (IDEA "commit selected"); `amend` rewrites the previous commit. */
  "git:commit": {
    /** `taskId` lets the bottom task bar's ✕ abort the running commit. */
    params: { message: string; paths: string[]; amend?: boolean; taskId?: string };
    result: GitCommitResultView;
  };
  /** Both sides of one file: work tree vs HEAD, or a commit vs its first parent. */
  "git:diff": {
    params: { path: string; mode: "worktree" | "commit"; hash?: string };
    result: GitDiffView;
  };
  /** Push the current branch (`git push`); credential prompts are disabled. */
  "git:push": { params: { taskId?: string }; result: GitPushResultView };
  /** Update Project: `git pull --ff-only` on the current branch. */
  "git:pull": {
    params: { mode?: "ff" | "merge" | "rebase"; taskId?: string };
    result: { ok: boolean; diverged?: boolean; error?: string; cancelled?: boolean };
  };
  /** IDEA "Push" dialog: commits ahead of upstream (+ changed files) + current branch. */
  "git:pushPreview": {
    params: Record<string, never>;
    result: {
      branch: string | null;
      hasUpstream: boolean;
      commits: Array<{ hash: string; subject: string; body: string; files: Array<{ status: string; path: string }> }>;
    };
  };
  /** Push with an explicit target (editable remote branch): `git push -u <remote> <local>:<target>`. */
  "git:pushTo": { params: { remote: string; refspec: string; taskId?: string }; result: { ok: boolean; error?: string; cancelled?: boolean } };
  /** Recent commit messages (newest first, duplicates collapsed) for the commit-dialog history popup. */
  "git:messageHistory": { params: Record<string, never>; result: string[] };
  /** Commit file-row context menu (IDEA): rollback / delete / stage / ignore / patch-as-text. */
  "git:rollbackFiles": { params: { paths: string[] }; result: GitMutationResultView };
  "git:deleteFiles": { params: { paths: string[] }; result: GitMutationResultView };
  "git:addFiles": { params: { paths: string[] }; result: GitMutationResultView };
  "git:ignoreAdd": { params: { path: string }; result: GitMutationResultView };
  "git:diffPatch": { params: { paths: string[] }; result: GitMutationResultView & { patch?: string } };
  /** Git tool window mutations (IDEA log context menu). Conflicts surface git's own stderr. */
  "git:checkout": { params: { branch: string; taskId?: string }; result: GitMutationResultView };
  /** Force checkout discards local changes to the blocked files (UI must confirm). */
  "git:checkoutForce": { params: { branch: string; taskId?: string }; result: GitMutationResultView };
  /** Smart checkout: stash → switch → pop. `ok` with `error` = switched but the pop conflicted. */
  "git:checkoutSmart": { params: { branch: string; taskId?: string }; result: GitMutationResultView };
  /** Tag checkout (IDEA's tag menu): `git checkout --detach tags/<tag>`. */
  "git:checkoutTag": { params: { tag: string; taskId?: string }; result: GitMutationResultView };
  "git:branchCreate": { params: { name: string; startPoint?: string }; result: GitMutationResultView };
  "git:branchDelete": { params: { name: string; force?: boolean }; result: GitMutationResultView };
  "git:tagCreate": { params: { name: string; startPoint?: string }; result: GitMutationResultView };
  "git:cherryPick": { params: { hash: string; taskId?: string }; result: GitMutationResultView };
  "git:revert": { params: { hash: string; taskId?: string }; result: GitMutationResultView };
  "git:merge": { params: { branch: string; taskId?: string }; result: GitMutationResultView };
  /** Branch menu "Rebase '<current>' onto '<ref>'" — a stopped rebase surfaces git's stderr. */
  "git:rebaseOnto": { params: { ref: string; taskId?: string }; result: GitMutationResultView };
  /** Branch menu "Pull into '<current>' Using Merge/Rebase" for a remote branch. */
  "git:pullBranch": {
    params: { remote: string; short: string; mode: "merge" | "rebase"; taskId?: string };
    result: GitMutationResultView;
  };
  /** Branch menu "Compare with '<current>'": the two commit sets that differ. */
  "git:compareRefs": { params: { ref: string }; result: GitCompareView };
  /** IDEA Conflicts dialog: paths git refuses to check out over (unmerged index). */
  "git:unmergedFiles": {
    params: Record<string, never>;
    result: { files: Array<{ path: string; status: string }> };
  };
  /** Which operation left the index unmerged — the merge view names both sides from
   *  this instead of a bare "对方" (stash pop conflicts are your own local edits). */
  "git:conflictSource": {
    params: Record<string, never>;
    result: {
      kind: "merge" | "cherry-pick" | "revert" | "rebase" | "stash" | "unknown";
      branch: string | null;
      other: string | null;
      subject: string | null;
      stashOn: string | null;
    };
  };
  /** Accept Yours/Theirs: take one side of a conflicted file and stage it. */
  "git:resolveConflict": { params: { path: string; side: "ours" | "theirs" }; result: GitMutationResultView };
  /** Hand-resolved in an editor: stage the file to clear the unmerged state. */
  "git:markResolved": { params: { path: string }; result: GitMutationResultView };
  /** The three merge stages of a conflicted file (base/ours/theirs; null = side absent)
   *  and git-xdiff change hunks per side (null = unavailable) so the merge view can show
   *  each pane its own file content with git's conflict layout. */
  "git:conflictVersions": {
    params: { path: string };
    result: {
      base: string | null;
      ours: string | null;
      theirs: string | null;
      oursHunks: Array<{ b0: number; b1: number; s0: number; s1: number }> | null;
      theirsHunks: Array<{ b0: number; b1: number; s0: number; s1: number }> | null;
    };
  };
  /** Merge view Apply: write the merged content and stage the file. */
  "git:writeConflictResolution": {
    params: { path: string; content: string };
    result: GitMutationResultView;
  };
  /** Mixed reset: moves the branch, keeps the working tree. */
  "git:resetMixed": { params: { hash: string; taskId?: string }; result: GitMutationResultView };
  /** format-patch of one commit, saved to the temp folder and revealed in the file manager. */
  "git:createPatch": { params: { hash: string }; result: GitMutationResultView & { path?: string } };
  /** Drop the commit and replay everything after it (`rebase --onto`). */
  "git:dropCommit": { params: { hash: string; taskId?: string }; result: GitMutationResultView };
  /** Fold a contiguous run of commits (newest-first) into one and amend with `message`. */
  "git:squashCommit": { params: { hashes: string[]; message: string; taskId?: string }; result: GitMutationResultView };
  /** IDEA "Edit Commit Message": rewrite one commit's message, tree untouched. */
  "git:rewordCommit": { params: { hash: string; message: string; taskId?: string }; result: GitMutationResultView };
  /** Undo a squash: hard reset back to the pre-squash HEAD (IDEA "Commits Squashed → Undo"). */
  "git:undoSquash": { params: { head: string; taskId?: string }; result: GitMutationResultView };
  /** Abort a running git mutation that was started with a `taskId` (bottom task
   *  bar ✕): the main process aborts the AbortController, killing the child. */
  "git:cancelTask": { params: { taskId: string }; result: { ok: boolean } };
  /** The recorded latest squash (per-repo, .git state file) for the right-click Undo Squash
   *  and the log's squash badge (`result` row, `folded` tooltip). */
  "git:squashUndoInfo": {
    params: Record<string, never>;
    result: {
      found: boolean;
      branch?: string;
      headBefore?: string;
      headShort?: string;
      ts?: string;
      result?: string;
      folded?: Array<{ hash: string; subject: string }>;
      reason?: "none" | "other-branch";
    };
  };
  /** Full commit messages (%B) of the given hashes — squash dialog prefill. */
  "git:commitMessages": { params: { hashes: string[] }; result: string[] };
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
  "terminal:profiles": { params: Record<string, never>; result: TerminalProfilesView };
  "terminal:create": { params: { cols: number; rows: number; profileId?: string }; result: TerminalCreateResult };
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
  /** 用户点了「下载」：仅 `available` 状态下才有实际动作。 */
  "updater:download": { params: Record<string, never>; result: UpdaterStatus };
  "updater:pause": { params: Record<string, never>; result: UpdaterStatus };
  "updater:resume": { params: Record<string, never>; result: UpdaterStatus };
  "updater:cancel": { params: Record<string, never>; result: UpdaterStatus };
  "updater:install": { params: Record<string, never>; result: null };
  /** 官方公告：从更新源同域名的 announcements.json 拉，失败不报错。 */
  "announcements:list": { params: Record<string, never>; result: AnnouncementsResult };
  "shell:openExternal": { params: { url: string }; result: boolean };
  "webPreview:open": { params: { id: string; url: string } & WebPreviewBounds; result: boolean };
  "webPreview:resize": { params: { id: string } & WebPreviewBounds; result: boolean };
  "webPreview:command": { params: { id: string; action: WebPreviewAction }; result: boolean };
  /** Connection test for the wizard / settings: calls the provider's models endpoint from the main process. */
  "model:probe": { params: { request: ModelProbeRequest }; result: ModelProbeResult };
  /** Desensitized model list from lajid (SyncPlan / config.toml). */
  "models:catalog": { params: Record<string, never>; result: DaemonModelCatalog | null };
  /** Pre-send gate: whether the daemon can resolve the composer's model, plus dialog candidates. */
  "models:sendGuard": { params: { modelId: string }; result: SendModelVerdict };
  /** Usage page: `GetUsage` when the daemon has it, else the local ledger. */
  "usage:report": { params: { query: UsageQuery }; result: UsageReport };
  /** `stored: false` means the file has never been written. */
  "automation:jobs:list": {
    params: Record<string, never>;
    result: { stored: boolean; jobs: import("./scheduled-jobs").PersistedScheduledJob[] };
  };
  "automation:jobs:save": {
    params: { jobs: import("./scheduled-jobs").PersistedScheduledJob[] };
    result: null;
  };
  /** Keep a scheduled-task run out of the workspace sidebar. */
  "automation:runs:hide": { params: { runId: string }; result: null };
  "automation:fires:reconcile": {
    params: Record<string, never>;
    result: { jobs: import("./scheduled-jobs").PersistedScheduledJob[] };
  };
  "automation:fire:patch": {
    params: {
      jobId: string;
      fireId: string;
      status: "success" | "skip" | "fail" | "running";
      label?: string;
      duration?: string;
      note?: string;
      runId?: string;
    };
    result: null;
  };
  "mcp:list": { params: Record<string, never>; result: McpListView };
  "mcp:reload": { params: { name: string; authorize?: boolean }; result: ReloadMcpServerResponseProto };
  "mcp:logout": { params: { name: string }; result: LogoutMcpServerResponseProto };
  "mcp:config": { params: Record<string, never>; result: McpConfigView };
  "mcp:addServer": { params: { form: McpServerForm }; result: McpConfigWriteResult };
  "mcp:removeServer": { params: { name: string }; result: McpConfigWriteResult };
  "mcp:customList": { params: Record<string, never>; result: McpCustomListView };
  /** `text` is a single-key Cursor JSON snippet; `previousName` when renaming on edit. */
  "mcp:customSave": { params: { text: string; previousName?: string }; result: McpCustomSaveResult };
  "mcp:customSaveDocument": { params: { text: string }; result: McpCustomSaveResult };
  "mcp:customDelete": { params: { name: string }; result: McpCustomSaveResult };
  /** Per-tool enable/disable for a custom MCP server (hot-reloads daemon config). */
  "mcp:setDisabledTools": { params: { name: string; disabledTools: string[] }; result: McpCustomSaveResult };
  /** Open a path in the OS file manager / default editor (config files outside the workspace). */
  "shell:openPath": { params: { path: string }; result: boolean };
  /** Open or focus the in-app Editor window for a workspace. */
  "editor:open": { params: { workspace: string; forceNew?: boolean; sessionRootRunId?: string }; result: null };
  /** Open or focus the Editor window and reveal a workspace-relative file. */
  "editor:openFile": { params: { workspace: string; relPath: string; line?: number }; result: null };
  /** Focus the Editor window for a workspace (creates it when missing). */
  "editor:focus": { params: { workspace: string; sessionRootRunId?: string }; result: null };
  /** Focus the Agent window and switch to the given workspace (from Editor window). */
  "agent:focus": { params: { workspace: string }; result: null };
  /** Raise the Agent window without switching workspace (Command Palette / menu). */
  "window:focusAgent": { params: Record<string, never>; result: null };
  /** Workspace paths with a visible Editor window (embedded BrowserWindow or external workbench). */
  "editor:list": { params: Record<string, never>; result: { workspaces: string[] } };
  /** Resolve a git worktree checkout for a session; null when the session shares the workspace. */
  "worktree:resolve": {
    params: { workspaceRoot: string; sessionRootRunId: string };
    result: { path: string | null };
  };
  /**
   * 为「从此处开分支 → 创建工作树」新开一个 checkout。
   * 只对 git 仓库有效；非 git 工作区返回 `not_a_git_repo`，调用方退回共用工作空间。
   */
  "worktree:create": {
    params: { workspaceRoot: string };
    result: { ok: true; path: string } | { ok: false; reason: string };
  };
  /** 当前工作区能不能开工作树（git 仓库）。 */
  "worktree:available": { params: { workspaceRoot: string }; result: boolean };
  /** 分支会话首条消息落地后，把 worktree 绑到它的会话根 Run。 */
  "worktree:bind": { params: { workspaceRoot: string; sessionRootRunId: string }; result: null };
  /** 删除分支会话的 checkout（用户确认之后才调）。 */
  "worktree:remove": { params: { path: string }; result: null };
  /** Open Editor in the session worktree checkout (requires `worktree:resolve`). */
  "worktree:openWindow": {
    params: { workspaceRoot: string; sessionRootRunId: string };
    result: null;
  };
  "skills:list": { params: Record<string, never>; result: SkillListView };
  "skills:market": { params: { refresh?: boolean }; result: SkillMarketView };
  "skills:install": { params: { id: string; scope: SkillScope; workspaces?: string[] }; result: SkillSaveResult };
  "skills:uninstall": { params: { name: string }; result: SkillSaveResult };
  "skills:toggle": { params: { name: string; scope: SkillScope; enabled: boolean }; result: SkillSaveResult };
  "skills:save": { params: { text: string; scope: SkillScope; previousName?: string }; result: SkillSaveResult };
  "skills:read": { params: { name: string; scope: SkillScope }; result: string };
  /** Market skill SKILL.md body (for detail sheet). */
  "skills:readMarketBody": { params: { id: string }; result: string };
  /** Payload file lists (references / scripts / assets) for the detail sheet sections. */
  "skills:packContents": { params: { id: string }; result: SkillPackContents };
  /** Read one pack file (references/ scripts/ assets/ or SKILL.md); rejects traversal. */
  "skills:readPackFile": { params: { id: string; rel: string }; result: string };
  /** Registered SkillHub sources (official source appended by main). */
  "skills:sourcesList": { params: Record<string, never>; result: { sources: SkillHubSource[] } };
  /** Persist user sources; returns the effective list (official re-appended). */
  "skills:sourcesSave": { params: { sources: SkillHubSource[] }; result: { sources: SkillHubSource[] } };
  /** Prefetch every catalog pack into the local cache for offline use. */
  "skills:syncAll": { params: Record<string, never>; result: SkillHubSyncResult };
  "skills:delete": { params: { name: string; scope: SkillScope }; result: SkillSaveResult };
  /** Native file picker for SKILL.md; null when dismissed. */
  "skills:pickUpload": { params: Record<string, never>; result: string | null };
  "skills:upload": { params: { sourcePath: string; scope: SkillScope }; result: SkillSaveResult };
  /**
   * 导出标准技能模板（`templates/skill-packs/`）：三个包 + `怎么改.md` 打成一个 zip，
   * 用户在另存为对话框里自选位置。技能包是目录形态（SKILL.md / references / assets /
   * scripts），单文件另存承载不了，所以交付压缩包。
   */
  "skills:downloadTemplate": {
    params: Record<string, never>;
    result: SkillTemplatesDownload | SkillTemplatesCanceled | null;
  };
  "plugins:market": { params: { refresh?: boolean }; result: PluginMarketView };
  /**
   * 市场的一页。筛选、分面、排序留在主进程：合并后的外部目录约 1.1 万行，
   * 每次打开都整包序列化给渲染进程就是创意工坊的打开耗时。
   */
  "plugins:marketPage": { params: PluginMarketQuery; result: PluginMarketPageView };
  "plugins:sourcesList": { params: Record<string, never>; result: { sources: PluginHubSource[] } };
  "plugins:sourcesSave": { params: { sources: PluginHubSource[] }; result: { sources: PluginHubSource[] } };
  "plugins:list": { params: Record<string, never>; result: PluginListView };
  "plugins:workbench": { params: Record<string, never>; result: VisualPluginDto[] };
  "plugins:trustWorkbench": { params: { id: string; trusted: boolean; skin?: string }; result: PluginActionResult };
  "plugins:install": { params: { id: string; skin?: string }; result: PluginActionResult };
  /**
   * 预检一批市场条目「到底能不能装」：下载仓库但不落注册表。外部市场里大量条目
   * 是别的 Agent 应用的运行时插件，点安装才失败会让人以为按钮坏了。
   */
  "plugins:probe": {
    params: { ids: string[] };
    result: { results: PluginProbeResult[] };
  };
  /**
   * 详情弹窗懒加载发布信息：下载量 + release body（变更日志页签）。
   * 只对 `install.type = "release"` 的行有数据；网络不可达时返回 null。
   */
  "plugins:releaseInfo": {
    params: { owner: string; repo: string; tag: string; asset: string };
    result: PluginReleaseInfo | null;
  };
  "plugins:enable": { params: { id: string; installDeps?: boolean }; result: PluginActionResult };
  "plugins:disable": { params: { id: string }; result: PluginActionResult };
  /**
   * Client-side UI plugins (widgets / pets / backgrounds) installed from an
   * external market, ready for the renderer to `<script src>` them over
   * `laji-plugin://`. Loader metadata decides how they are started.
   */
  "plugins:webExtensions": { params: Record<string, never>; result: WebExtensionDto[] };
  /**
   * The renderer gave up on an extension (threw while loading, or took the app
   * down): stop loading it and stop offering it, instead of failing every boot.
   */
  "plugins:webExtFailed": { params: { id: string; reason: string }; result: { ok: boolean } };
  "plugins:uninstall": { params: { id: string }; result: PluginActionResult };
  /**
   * 点开详情页里的一条贡献：技能/规则/上下文层读包内原文，MCP 回展开后的启动配置
   * （`${python}` → 绝对路径，环境变量 keys 脱敏），让「它到底跑什么」看得见。
   */
  "plugins:readContribution": {
    params: { id: string; kind: PluginContributionKind; name: string; ref: string };
    result: PluginContributionDetail;
  };
  /** Native directory picker for plugin pack root; null when dismissed. */
  "plugins:pickInstall": { params: Record<string, never>; result: string | null };
  /** Install from local directory containing laji.plugin.toml. */
  "plugins:installPath": { params: { sourcePath: string; skin?: string }; result: PluginActionResult };
  /** 唤起插件内嵌的独立客户端产物（脱离宿主启动）。 */
  "plugins:openStandalone": {
    params: { id: string; standaloneId?: string };
    result: { name: string; executable: string };
  };
  /** Daemon view of plugins-registry.json; null when RPC unavailable. */
  "plugins:runtime": { params: Record<string, never>; result: PluginRuntimeView | null };
  "experts:list": { params: Record<string, never>; result: ExpertListView };
  "experts:setActive": { params: { id: string | null }; result: ExpertListView };
  "experts:setEnabled": { params: { id: string; enabled: boolean }; result: ExpertListView };
  "experts:read": { params: { id: string }; result: string };
  "experts:save": { params: { text: string; previousId?: string }; result: ExpertSaveResult };
  "experts:delete": { params: { id: string }; result: ExpertListView };
  "experts:market": { params: { refresh?: boolean }; result: ExpertMarketView };
  "experts:install": { params: { id: string }; result: ExpertSaveResult };
  "experts:readMarketBody": { params: { id: string }; result: string };
  /** Read the text of one installed pack script (`bin/...`) for the click-to-view viewer. */
  "experts:readBin": { params: { id: string; rel: string }; result: string };
  /** `SKILL.md` text for one bundled skill (installed catalog first, pack dir as fallback). */
  "experts:readSkill": { params: { id: string; name: string }; result: string };
  /** Native picker for expert pack directory or .zip; null when dismissed. */
  "experts:pickUpload": { params: Record<string, never>; result: string | null };
  /** Parse the picked pack and report id conflicts BEFORE anything is written. */
  "experts:precheckUpload": { params: { sourcePath: string }; result: ExpertUploadPrecheck };
  /** Install from local pack (metadata.json + persona). */
  "experts:upload": {
    params: { sourcePath: string; confirmOverwrite?: boolean };
    result: ExpertSaveResult;
  };
  /** Read-only sample packs shipped for authoring (`templates/expert-packs`). */
  "experts:templates": { params: Record<string, never>; result: ExpertTemplateCard[] };
  /** Save-as dialog → export the sample packs as one .zip the user can unpack anywhere. */
  "experts:downloadTemplates": {
    params: Record<string, never>;
    result: ExpertTemplatesDownload | ExpertTemplatesCanceled | null;
  };
  /** Read project + global memory markdown for the memory edge-dock panel. */
  "memory:show": {
    params: { workspace?: string; excludeSessionRoot?: string };
    result: MemoryView;
  };
  /** Scan `userData/skins/<id>/skin.json` → installed CSS skin-pack cards. */
  "skins:list": { params: Record<string, never>; result: SkinPackCard[] };
  /** Full text of one pack's skin.css (cache key = card rev); null when gone. */
  "skins:readCss": { params: { id: string }; result: string | null };
  /** Pack preview image as a data URL (declared in skin.json `preview`); null = none/fallback. */
  "skins:preview": { params: { id: string; file?: string }; result: string | null };
  /** Pack background image (skin.json `backgrounds` entry) as a data URL; null = none/fallback. */
  "skins:background": { params: { id: string; file: string }; result: string | null };
  /** Native picker for a skin pack .zip; null when dismissed. */
  "skins:pickInstall": { params: Record<string, never>; result: string | null };
  /**
   * 安装/替换皮肤包。两个来源：`sourcePath`（原生选择器、拖入的磁盘文件）
   * 或 `dataBase64` + `name`（剪贴板粘贴、拿不到真实路径的拖入）：后者由主进程
   * 写临时 zip 再走同一套解压校验，安装完删除临时文件。
   */
  "skins:install": {
    params: { sourcePath?: string; name?: string; dataBase64?: string };
    result: { ok: true; id: string; name: string; replaced: boolean } | { ok: false; error: string };
  };
  /** Remove an installed pack; remaining cards. */
  "skins:delete": { params: { id: string }; result: SkinPackCard[] };
  /** Reveal `userData/skins/` in the OS file manager. */
  "skins:openFolder": { params: Record<string, never>; result: boolean };
  /** 用户壁纸库清单（`userData/skin-wallpapers/`，已按文件名排序 = 轮播顺序）。 */
  "skins:wallpapers": { params: Record<string, never>; result: SkinWallpaperDto[] };
  /** 原生多选图片 → 复制进壁纸库；null = 用户取消。result = 本次导入的文件名。 */
  "skins:wallpaperUpload": { params: Record<string, never>; result: string[] | null };
  /** 一张用户壁纸 → data URL；非法名 / 缺文件返回 null。 */
  "skins:wallpaper": { params: { file: string }; result: string | null };
  /** 删一张壁纸，返回剩余清单。 */
  "skins:wallpaperDelete": { params: { file: string }; result: SkinWallpaperDto[] };
  /** Open memory markdown (or create empty) in the system default editor. */
  "memory:open": { params: { path: string }; result: boolean };
  /** Structured project-memory entries from the store (not the `.laji/memory.md` export view). */
  "memory:entries": { params: { workspace: string }; result: MemoryEntriesView };
  /** Add one memory entry (source = user_confirmed). */
  "memory:add": { params: { workspace: string; content: string }; result: MemoryWriteResult };
  /** Soft-delete one entry by id, then re-export `.laji/memory.md`. */
  "memory:remove": { params: { workspace: string; id: string }; result: MemoryWriteResult };
  /** Replace one entry: the new one supersedes the old id. */
  "memory:replace": {
    params: { workspace: string; id: string; content: string };
    result: MemoryWriteResult;
  };
  /** Overwrite the global memory markdown (`data_dir/memory.md`): a plain user file, no store involved. */
  "memory:saveGlobal": { params: { text: string }; result: boolean };
  /**
   * 挂起待裁决的候选事实。旧 daemon 没有该 RPC → `available: false`（卡片不显示），
   * 而不是把页面变成错误提示。
   */
  "memory:defers": { params: { workspace: string }; result: MemoryDefersView };
  /** 裁决一条：`accept` = 采纳候选（取代冲突条目），false = 维持既有条目。 */
  "memory:resolveDefer": {
    params: { workspace: string; id: string; accept: boolean };
    result: MemoryWriteResult;
  };
  /** Read workspace + global User Rules markdown for settings / edge panel. */
  "userRules:show": {
    params: { workspace?: string };
    result: UserRulesView;
  };
  /** Open User Rules markdown (or create empty) in the system default editor. */
  "userRules:open": { params: { path: string }; result: boolean };
  /**
   * Read-only security lists straight from the daemon (protected-path groups + factory hard-deny).
   * `null` on an older daemon that has no `GetSecurityCatalog`.
   */
  "security:catalog": {
    params: Record<string, never>;
    result: import("./security-config").SecurityCatalogView | null;
  };
  /** Open the daemon `config.toml` in the system default editor. */
  "security:openConfig": { params: Record<string, never>; result: boolean };
  /** macOS desktop automation permission checklist status (Accessibility + Screen Recording). */
  "desktop:permissionsStatus": {
    params: Record<string, never>;
    result: {
      platform: string;
      accessibility: boolean;
      screenRecording: boolean;
      needsRestart: boolean;
    };
  };
  /**
   * Start a native drag of the running Laji.app bundle so the user can drop it straight
   * into 隐私与安全性 的列表，而不用去 Finder 里翻路径。开发态没有 bundle，`started` 为 false。
   */
  "desktop:permissionsDrag": {
    params: Record<string, never>;
    result: { started: boolean; target: string | null };
  };
  "desktop:cuApprovalsList": {
    params: Record<string, never>;
    result: Array<{ key: string; decision: "always" | "denied" }>;
  };
  "desktop:cuApprovalsRemove": {
    params: { key: string };
    result: Array<{ key: string; decision: "always" | "denied" }>;
  };
  "desktop:cuApprovalsSet": {
    params: { key: string; decision: "always" | "denied" };
    result: Array<{ key: string; decision: "always" | "denied" }>;
  };
  "desktop:cuApprovalsClear": {
    params: Record<string, never>;
    result: Array<{ key: string; decision: "always" | "denied" }>;
  };
  "desktop:cuModelsLoad": {
    params: Record<string, never>;
    result: {
      version: 1;
      path: string;
      planner: string;
      decide: string;
      ground: string;
      models: Array<{
        id: string;
        name: string;
        provider: string;
        model_id: string;
        base_url: string;
        api_key: string;
        supports_vision: boolean;
      }>;
    };
  };
  "desktop:cuModelsSave": {
    params: {
      planner: string;
      decide: string;
      ground: string;
      models: Array<{
        id: string;
        name: string;
        provider: string;
        model_id: string;
        base_url: string;
        api_key: string;
        supports_vision: boolean;
      }>;
    };
    result: {
      version: 1;
      path: string;
      planner: string;
      decide: string;
      ground: string;
      models: Array<{
        id: string;
        name: string;
        provider: string;
        model_id: string;
        base_url: string;
        api_key: string;
        supports_vision: boolean;
      }>;
    };
  };
  /** Trigger native macOS permission registration + open the exact System Settings pane. */
  "desktop:permissionsRequest": {
    params: { kind: "accessibility" | "screen" };
    result: {
      platform: string;
      accessibility: boolean;
      screenRecording: boolean;
      needsRestart: boolean;
    };
  };
  /** Relaunch Laji so newly granted macOS Screen Recording permission takes effect immediately. */
  "desktop:permissionsRelaunch": { params: Record<string, never>; result: boolean };
  /**
   * 临时放开安全确认：`minutes = 0` 立即收回。
   *
   * 返回设置后剩余的秒数。放开的只是「不再逐次询问」——受保护路径与出厂硬拒
   * 仍然拒绝，所以这里不需要二次确认。
   */
  "security:relax": { params: { minutes: number }; result: number };
  /**
   * 生效配置的只读面（设置页）：白名单键 + 当前生效值，值直接来自 daemon 读的那份 `config.toml`。
   *
   * `null` = 旧 daemon 没有 `GetConfig`；密钥类字段永远不会出现在这里。
   */
  "config:get": {
    params: Record<string, never>;
    result: { configPath: string; entries: import("./config-view").ConfigEntryView[] } | null;
  };
  /**
   * 改白名单键：daemon 校验范围 → 保注释写 `config.toml` → 热重载 → 返回**回读**的生效值。
   *
   * 键不在白名单 / 值越界 → 抛错（渲染层把 message 提示给用户）；不做部分写入。
   */
  "config:update": {
    params: { values: Record<string, string> };
    result: { entries: import("./config-view").ConfigEntryView[]; error: string };
  };
  /** Read model-interactions JSONL for Session Inspector TO MODEL cards. */
  "inspector:modelInteractions": {
    params: { sessionRootRunId: string; runId?: string };
    result: import("@laji/client-core/shared/model-interaction-log").ModelInteractionsLoadResult;
  };
  /** Read memory-ops JSONL (mens0 recall/retain/commit audit). */
  "inspector:memoryOps": {
    params: { sessionRootRunId: string; runId?: string };
    result: import("@laji/client-core/shared/memory-ops-log").MemoryOpsLoadResult;
  };
  /** Dev-only: reload the Agent renderer (CSS / Vite). */
  "dev:reload": { params: { hard?: boolean }; result: null };
  /** Dev-only: toggle Chromium DevTools for the Agent window. */
  "dev:toggleDevTools": { params: Record<string, never>; result: null };
  /**
   * 重启宿主。装完依赖（驱动安装器只写用户 PATH）不重启就看不见新命令，
   * 而重启前的那几个工具真的调不通，只能把这一步做成一键。
   */
  "app:relaunch": { params: Record<string, never>; result: null };
  /** Dev-only: reveal the userData logs directory in the file manager. */
  "dev:openLogs": { params: Record<string, never>; result: null };
  /** Open the global screenshot overlay (same as Ctrl+Alt+S). */
  "snip:start": { params: Record<string, never>; result: null };
  /** Renderer reports the theme it actually painted so the native window chrome can follow it.
   *  `chromeColor`（可省）：壁纸模式下渲染层按「壁纸顶部主色 + scrim」算出的 caption 染色，
   *  原生 titleBarOverlay 不支持透明，只能用近似底色融入壁纸。 */
  "desktop:chromeTheme": { params: { theme: "light" | "dark"; dimmed?: boolean; skin?: string; accent?: string; chromeColor?: string }; result: null };
  /**
   * 页面内查找（Ctrl+F 搜索条）：主进程走 Chromium 原生 `findInPage`，自带浏览器式
   * 高亮。每次匹配计数变化以 `findResult` 事件推回（`findNext: true` 时 active 递进）。
   */
  "find:start": { params: { query: string; forward?: boolean; findNext?: boolean }; result: null };
  /** 关闭查找：清除原生高亮与选区（搜索条关闭时必须调用）。 */
  "find:stop": { params: Record<string, never>; result: null };
  /**
   * 渲染层已把持久化的皮肤应用到首帧（settings 已 dispatch、皮肤包 CSS 已注入）。
   * 主进程等到这个信号才显示主窗口，否则会先露出默认皮肤再切走。
   */
  "ui:ready": { params: Record<string, never>; result: null };
  /**
   * 创造模式舞台的「生成」：工作台自己跑一次视频 job，不经用户会话。
   *
   * 参数是结构化的（时长 / 画幅 / 模型），不是拼进提示词的一句话——
   * 这是它能被称为客户端而不是壳的分界线。
   */
  "studio:generate": {
    params: {
      prompt: string;
      /** 出图 / 出片 / 出音：省略按出片（老调用方不用改）。 */
      kind?: "image" | "video" | "audio";
      model?: string;
      duration?: number;
      resolution?: "480p" | "720p" | "1080p" | "4K";
      /** 用户选的帧率：界面上选什么就发什么，主进程照它算帧数。 */
      fps?: number;
      aspectRatio?: "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4";
      filename?: string;
      /** 参考素材（工作区相对路径）：按 refMode 当首帧/尾帧/参考图。 */
      refs?: string[];
      /** 参考模式（首帧/尾帧/全能参考/风格参考），决定 refs 怎么进请求。 */
      refMode?: string;
      /** 尾帧图（工作区相对路径）：让这一条收在指定画面上。 */
      lastFrame?: string;
      /**
       * 调用方给的 job id：心跳和取消都靠它对上号。
       * 省略时主进程自己生成一个，结果里回传。
       */
      jobId?: string;
      /** 当前短剧的素材目录名（名称-id）：产物落到 `产物/<它>/`。 */
      dramaDir?: string;
    };
    result: {
      ok: boolean;
      relPath?: string;
      bytes?: number;
      jobId?: string;
      elapsedMs?: number;
      error?: string;
    };
  };
  /**
   * 停掉一个正在跑的生成。
   *
   * 只是中止请求/轮询并收拾临时文件；已经落盘的产物不动。
   * 没有这个 job 时返回 `{ ok: true, canceled: false }`，界面按「早已结束」处理。
   */
  "studio:cancel": {
    params: { jobId: string };
    result: { ok: boolean; canceled: boolean };
  };
  /**
   * 现在还在断的生成单 id。
   *
   * 界面从创作台/别的皮肤切回对话时，心跳可能已经断了一拍：拿这个问一句就能分清
   * 「主进程真的还在跑」和「记录里挂着 running 但早就没了」，不必靠猜。
   */
  "studio:active": {
    params: Record<string, never>;
    result: string[];
  };
  /**
   * 最近这些生成单的结局账本（按时间倒序）。
   *
   * 生成是主进程在跑、产物也是它写的；渲染进程刷新（切皮肤、热更、重开窗口）就丢了
   * 那次 IPC 的返回值，界面只能把记录标成「中断」。重进对话时用它把已落盘的成片认回来。
   * 账本读不出来时返回空数组——认不回来最多是重跑一版，不该把界面卡住。
   */
  "studio:results": {
    params: Record<string, never>;
    result: StudioJobResult[];
  };
  /**
   * 局部重拍：抽一帧、按指令改、有蒙版就只贴回选区。
   *
   * 回来的 `composedRel` 直接当首帧喂给生成，新产物落成这一镜的新版本，旧版不覆盖。
   */
  "studio:reframe": {
    params: {
      shotId: string;
      videoRel?: string;
      atSec?: number;
      frameRel?: string;
      instruction: string;
      /** 蒙版 PNG data URL：白=重画，黑=保留原样。不传就是整帧重画。 */
      maskDataUrl?: string;
      model?: string;
      resolution?: "480p" | "720p" | "1080p" | "4K";
      aspectRatio?: "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4";
      refs?: string[];
      dir?: string;
    };
    result: {
      ok: boolean;
      frameRel?: string;
      editedRel?: string;
      composedRel?: string;
      error?: string;
      canceled?: boolean;
    };
  };
  /**
   * 关键帧：一镜先出首帧/尾帧两张图，再拿它们驱动视频。
   *
   * 已经出过的（`firstRel`/`lastRel` 非空）会跳过，所以这个接口可以反复调，
   * 只补缺的那张。单张失败不阻断整批，失败明细原样带回去。
   */
  "studio:keyframes": {
    params: {
      shots: {
        id: string;
        prompt: string;
        /** 结尾时画面变在哪里；不给就只出首帧 */
        change?: string;
        firstRel?: string;
        lastRel?: string;
      }[];
      style?: string;
      model?: string;
      resolution?: "480p" | "720p" | "1080p" | "4K";
      aspectRatio?: "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4";
      refs?: string[];
      jobId?: string;
    };
    result: {
      done: { id: string; firstRel?: string; lastRel?: string }[];
      failed: { id: string; kind: "first" | "last"; error: string }[];
      canceled?: boolean;
    };
  };
  /**
   * 把一集的镜头按顺序拼成一条成片。
   *
   * 没出片的镜头直接跳过（不报错），`skipped` 里指名道姓带回去；
   * 分辨率/画幅跟生成时一致时镜头尺寸不齐也能对齐补齐。
   */
  "studio:concat": {
    params: {
      parts?: string[];
      /** 每镜的配音（工作区相对），和 parts 下标对齐；空串表示这一镜没人说话。 */
      dubs?: string[];
      filename?: string;
      /** 成片画布：跟生成时的分辨率/画幅一致，镜头尺寸不齐时按它补齐 */
      resolution?: string;
      aspectRatio?: string;
    };
    result: {
      ok: boolean;
      relPath?: string;
      bytes?: number;
      parts?: number;
      skipped?: string[];
      note?: string;
      error?: string;
    };
  };
  /** 一句台词合成一次，落成 `配音/<name>.flac`，路径直接进 `studio:concat` 的 dubs。 */
  "studio:tts": {
    params: { text: string; voiceRel: string; name?: string; emoText?: string; unloadModel?: boolean };
    result: { ok: boolean; relPath?: string; error?: string };
  };
  /**
   * 生成队列的当下快照：排在前面的还有几个、当前跑到哪、还剩多久。
   *
   * ETA 是按实测「秒/帧」标定算的，不是按条数凑的百分比——本地出片一动就是几分钟，
   * 一个假的百分比比不给还难受。
   */
  "studio:queue": {
    /** action 不给就是只读快照；pause/resume 是按住/放开后面的单。 */
    params: { action?: "pause" | "resume" };
    result: { running?: string; queued: string[]; etaMs: number | null; paused?: boolean };
  };
  /**
   * 创造模式的上传入口：弹系统文件对话框，选中的素材复制进工作区 `素材/`。
   *
   * 取消时 `canceled: true` 且 `items` 为空 —— 界面据此什么都不做，别把取消当失败报错。
   */
  "studio:pickUpload": {
    params: { accept?: StudioAccept; dramaDir?: string };
    result: StudioUploadResult;
  };
  /**
   * 粘贴 / 拖放进来的文件：没有磁盘路径，直接把字节交给主进程写进 `素材/`。
   * 和 `studio:pickUpload` 回同一份结果，界面处理不用分两套。
   */
  "studio:importFiles": {
    params: { files: { name: string; dataBase64: string }[]; accept?: StudioAccept; dramaDir?: string };
    result: StudioUploadResult;
  };
  /**
   * 资产页：列出工作区里真正存在的媒体文件（`素材/` 是传进来的，`产物/` 是生成出来的）。
   *
   * 按修改时间新→旧排好，界面只管分组和筛选，不再自己扫目录。
   */
  "studio:assets": {
    params: { dramaDir?: string };
    result: StudioAssetItem[];
  };
  /**
   * 智能导入角色包：选一个 zip 或一个文件夹，里面按人名分目录，一次把角色卡建好。
   * 图片会落进 `素材/<名称-id>/角色/<名字>/`，回来的是可以直接上卡的数据。
   */
  "studio:importCastPack": {
    params: { dramaDir?: string };
    result: StudioCastPackResult;
  };
  /**
   * 项目包导入：一个 zip 或文件夹，里面按 剧本 / 角色 / 场景 / 道具 / 设定 分目录。
   * 图片落进 `素材/<名称-id>/`，剧本与设定原文原样回给渲染层去落槽位。
   */
  "studio:importProjectPack": {
    params: { dramaDir?: string };
    result: StudioProjectPackResult;
  };
  /** 从输入卡拖进来/粘进来的 zip：没有磁盘路径，字节直接交给主进程解。 */
  "studio:importPackFiles": {
    params: { files: { name: string; dataBase64: string }[]; dramaDir?: string };
    result: StudioProjectPackResult;
  };
  /** 工作台生字：一次 chat/completions 往返，整段返回。 */
  "studio:chat": {
    params: {
      messages: { role: "system" | "user" | "assistant"; content: string }[];
      /** 不给就用模型池里「文本」那一档的选中项。 */
      modelId?: string;
    };
    result: { ok: boolean; text?: string; error?: string; elapsedMs: number };
  };
}

/** 一次上传的结果：收进来的素材 + 逐个失败的原因。 */
export interface StudioUploadResult {
  canceled: boolean;
  items: StudioUploadItem[];
  failed: { path: string; error: string }[];
  /**
   * 选的是一份 zip / 一个目录：那是整部剧的项目包，不是一张参考图。
   * 解好的内容放这里，界面去铺卡，不塞进参考位。
   */
  pack?: StudioProjectPackResult;
}

/**
 * 上传入口的类型筛选：image/video/audio 只收一种；image-video 图片和视频都收（视频节点的首帧/参考视频）；
 * pack 只收项目包（zip）；all 不限制。
 */
export type StudioAccept = "image" | "video" | "audio" | "image-video" | "pack" | "all";

/** 一份已收进工作区的素材。`rel` 是工作区相对路径，之后生成/预览都用它。 */
export interface StudioUploadItem {
  rel: string;
  /** 原文件名，界面显示这个。 */
  name: string;
  kind: "image" | "video" | "audio" | "text";
  bytes: number;
}

/**
 * 资产页里的一条媒体。`rel` 是工作区相对路径，预览直接拼 `laji-media://`。
 *
 * `source` 区分「我传上去的」和「工作台生成的」—— 两组在页面上分开展，
 * 用户找东西时先想的是这个。
 */
export interface StudioAssetItem {
  rel: string;
  name: string;
  kind: "image" | "video" | "audio";
  bytes: number;
  /** 文件修改时间（毫秒），按日期分组和排序都用它。 */
  mtimeMs: number;
  source: "upload" | "output";
}

/**
 * 一次生成单的结局（账本里的一条）。
 *
 * `jobId` 是主进程记的那张单；`ok` 且带 `relPath` 才表示成片已落盘、界面可以认回来。
 */
export interface StudioJobResult {
  jobId: string;
  ok: boolean;
  relPath?: string;
  bytes?: number;
  elapsedMs?: number;
  actualSecs?: number;
  note?: string;
  error?: string;
  canceled?: boolean;
  /** 记账时间（毫秒），用来倒序。 */
  at: number;
}

/** 角色包里认得的一个角色：定妆照一张、造型若干、人设一段原文。 */
export interface StudioCastPackRole {
  name: string;
  desc: string;
  portrait: string | null;
  looks: { name: string; rel: string }[];
  /** 一条声线（台词.wav 之类）；包里没录音就是 null。 */
  voice?: { name: string; rel: string } | null;
}

export interface StudioCastPackResult {
  canceled: boolean;
  roles: StudioCastPackRole[];
  /** 包里顺带带上的剧本：界面决定要不要拿它覆盖当前这一集。 */
  scriptText: string | null;
  scriptName: string | null;
  /** 没导进来的东西：认不出来、写不进去、超上限——不静默丢。 */
  warnings: string[];
  error?: string;
}

/** 项目包里认出来的一张卡：和角色包同一套（定妆 + 造型 + 人设）。 */
export interface StudioProjectPackAsset {
  name: string;
  desc: string;
  portrait: string | null;
  looks: { name: string; rel: string }[];
  /** 卡片声线（目录里的台词录音）；没有就是 null。 */
  voice?: { name: string; rel: string } | null;
}

/**
 * 一个短剧项目包的全部内容。
 *
 * 剧本是数组：包里可以有第 1..n 集，界面决定哪一份落当前页。
 */
export interface StudioProjectPackResult {
  canceled: boolean;
  script: { name: string; text: string }[];
  cover: string | null;
  /** 人物表原文：卡片人设的解析规则在渲染层，主进程不重复实现。 */
  castSheet: string | null;
  roles: StudioProjectPackAsset[];
  scenes: StudioProjectPackAsset[];
  props: StudioProjectPackAsset[];
  /** 全片风格提示词，出片时拼在每条镜头提示前面。 */
  style: string;
  /** 设定屏「风格」的候选名：`设定/风格.md` 写的是单行短名时才有。 */
  styleLabel: string;
  /** 设定屏「题材」：`设定/题材.md` 的第一行。 */
  genre: string;
  /** 全片禁忌，写成负向句。 */
  negative: string;
  warnings: string[];
  error?: string;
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

/** One file slice inside a run-level review tab (checkpoint base vs workspace). */
export interface RunReviewFilePayload {
  path: string;
  original: string;
  modified: string;
  addedLines: number;
  removedLines: number;
  /**
   * The file no longer exists on disk and the checkpoint has no base for it — it was created and
   * deleted inside the same run. Rendered as an explicit notice instead of an empty diff.
   */
  missing?: boolean;
}

export interface WebPreviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type WebPreviewAction = "back" | "forward" | "reload" | "close";

export interface WebPreviewState {
  url: string;
  loading: boolean;
  failed: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export type DesktopEvent =
  | { type: "workspace"; state: WorkspaceState }
  | { type: "settings"; settings: DesktopSettings }
  | { type: "terminal:data"; id: string; data: string }
  | { type: "terminal:exit"; id: string; exitCode: number }
  /** The session asked to show a workspace file (tool card / FilesChanged click). */
  | { type: "openFile"; path: string; line?: number; endLine?: number }
  | { type: "webPreview"; id: string; state: WebPreviewState | null }
  /** Side-by-side diff for an approval preview or a proposed write. */
  | {
      type: "openDiff";
      title: string;
      path: string | null;
      original: string;
      modified: string;
      /** Tool-call unified diff; used when disk already matches proposed (same as activity stream Write). */
      unifiedPreview?: string;
    }
  /** Stacked checkpoint diffs for every file in a run's FilesChanged summary. */
  | {
      type: "openRunReview";
      title: string;
      runId: string;
      files: RunReviewFilePayload[];
      /** `dialog` = modal over the chat instead of a Changes-panel document. */
      surface?: "panel" | "dialog";
    }
  | { type: "updater"; status: UpdaterStatus }
  | { type: "systemTheme"; dark: boolean }
  /** Menu / tray / global shortcut relayed to the renderer. */
  | { type: "command"; command: DesktopCommand }
  /** Screenshot finished; path is workspace-relative under `.laji/paste/`. */
  | { type: "snipAttach"; path: string }
  /** External surface (pet deep link) asked for this text to sit in the composer unsent. */
  | { type: "composerPrefill"; text: string }
  /** External surface (pet deep link) asked for a plugin entry panel to open; key = `<plugin id>#<entry id>`. */
  | { type: "openPluginEntry"; key: string }
  /** Main-process notice (screenshot failures, clipboard-only capture). */
  | { type: "notice"; level: "info" | "error"; message: string }
  /**
   * 生成进度心跳：正在跑的 job 每秒推一次。
   *
   * 只带「已经跑了多久」和主进程当前处在哪一步——本地同步接口不吐百分比，
   * 与其编一个假进度条，不如把计时如实摆出来。
   */
  | { type: "studio:progress"; jobId: string; stage: string; elapsedMs: number }
  /** 一单跑完了（不论成败）。刷新丢掉了那次 IPC 返回值的界面，靠它把成片接回去。 */
  | {
      type: "studio:result";
      jobId: string;
      ok: boolean;
      relPath?: string;
      bytes?: number;
      elapsedMs?: number;
      actualSecs?: number;
      note?: string;
      error?: string;
      canceled?: boolean;
    }
  /** 插件安装走到哪一步了（工坊安装弹框靠它点亮阶段列表）。 */
  | {
      type: "pluginInstall";
      /** 插件 id。 */
      id: string;
      phase: "start" | "step" | "done" | "failed";
      /** 这是首次安装还是重新启用；启用只是装依赖，不该报「已安装」。 */
      op?: "install" | "enable";
      /** 依赖准备的具体步骤；安装弹框拿它点亮一项。 */
      dep?: {
        id: string;
        label: string;
        phase: "detect" | "install" | "verify" | "ready" | "failed";
        detail?: string;
      };
      /** 失败原因（phase = "failed" 时才有）。 */
      error?: string;
      /** 装完需要重启宿主才生效。 */
      needsRestart?: boolean;
    }
  /** In-page find counter (Chromium `found-in-page` relayed from the main process). */
  | { type: "findResult"; matches: number; active: number }
  /** Embedded / external Editor windows changed (open or closed). */
  | { type: "editor:windows"; workspaces: string[] }
  /** Scheduled job fire rows reconciled with daemon (reload job list). */
  | { type: "automation:jobsUpdated" }
  /** Main-process cron/interval fired; renderer should CreateRun with stored pick. */
  | {
      type: "automation:fire";
      jobId: string;
      fireId: string;
      title: string;
      prompt: string;
      workspacePath: string;
      pick: object;
    };

export type DesktopCommand =
  | "newTask"
  | "palette"
  | "settings"
  | "toggleSidebar"
  | "toggleFloatToolRail"
  | "togglePanel"
  | "usage"
  | "mcp"
  | "wizard"
  | "openEditor"
  | "openAgent"
  | "findInPage";

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

type BaseFieldType = "string" | "number" | "object" | "boolean" | "array";
/** Optional fields use a trailing `?` (e.g. `boolean?` = boolean or omitted). */
type FieldType = BaseFieldType | `${BaseFieldType}?` | "string|null";
type Schema = Record<string, FieldType>;

const SCHEMAS: Record<InvokeMethod, Schema> = {
  "studio:pickUpload": { accept: "string?", dramaDir: "string?" },
  "studio:importFiles": { files: "array", accept: "string?", dramaDir: "string?" },
  "studio:assets": { dramaDir: "string?" },
  "studio:importCastPack": { dramaDir: "string?" },
  "studio:importProjectPack": { dramaDir: "string?" },
  "studio:importPackFiles": { files: "array", dramaDir: "string?" },
  "studio:chat": { messages: "array", modelId: "string?" },
  "studio:generate": {
    prompt: "string",
    kind: "string?",
    model: "string?",
    duration: "number?",
    resolution: "string?",
    fps: "number?",
    aspectRatio: "string?",
    filename: "string?",
    refs: "array?",
    refMode: "string?",
    lastFrame: "string?",
    jobId: "string?",
    dramaDir: "string?",
  },
  "studio:cancel": { jobId: "string" },
  "studio:concat": { parts: "array?", dubs: "array?", filename: "string?", resolution: "string?", aspectRatio: "string?" },
  "studio:tts": { text: "string", voiceRel: "string", name: "string?", emoText: "string?", unloadModel: "boolean?" },
  "studio:active": {},
  "studio:results": {},
  "studio:reframe": {
    shotId: "string",
    instruction: "string",
    videoRel: "string?",
    atSec: "number?",
    frameRel: "string?",
    maskDataUrl: "string?",
    model: "string?",
    resolution: "string?",
    aspectRatio: "string?",
    refs: "array?",
    dir: "string?",
  },
  "studio:keyframes": {
    shots: "array",
    style: "string?",
    model: "string?",
    resolution: "string?",
    aspectRatio: "string?",
    refs: "array?",
    jobId: "string?",
  },
  "studio:queue": { action: "string?" },
  "app:info": {},
  "zaomeng:open": {},
  "app:relaunch": {},
  "workspace:state": {},
  "workspace:pick": {},
  "studio:space": { specId: "string" },
  "studio:models": { specId: "string" },
  "studio:models:save": { specId: "string", config: "object" },
  "studio:wbModels": {},
  "studio:wbModels:save": { config: "object" },
  "workspace:open": { path: "string" },
  "workspace:remove": { path: "string" },
  "workspace:reorder": { paths: "array" },
  "workspace:revealInFolder": { path: "string" },
  "workspace:setToolDefaults": {
    path: "string",
    defaultSkills: "array?",
    defaultConnectors: "array?",
    defaultExperts: "array?",
  },
  "session:setToolSelection": {
    path: "string",
    sessionRootRunId: "string",
    skills: "array?",
    connectors: "array?",
    experts: "array?",
  },
  "session:migrateToolSelection": {
    path: "string",
    fromSessionRootRunId: "string",
    toSessionRootRunId: "string",
  },
  "session:setTaskTitle": { path: "string", sessionRootRunId: "string", title: "string" },
  "session:setTaskPinned": { path: "string", sessionRootRunId: "string", pinned: "boolean" },
  "session:setTaskArchived": { path: "string", sessionRootRunId: "string", archived: "boolean" },
  "session:share": { runId: "string", workspaceRoot: "string" },
  "runs:list": {},
  "runs:dismiss": { workspaceRoot: "string", sessionRootRunId: "string" },
  "runs:open": { runId: "string", workspaceRoot: "string" },
  "files:search": { query: "string", limit: "number" },
  "files:tree": { dir: "string" },
  "files:create": { dir: "string", name: "string", kind: "string" },
  "files:read": { path: "string" },
  "files:write": { path: "string", content: "string" },
  "files:readBlob": { path: "string" },
  "files:savePaste": { items: "array" },
  "files:saveClipboardImage": {},
  "files:beginPasteUpload": { name: "string", mimeType: "string" },
  "files:appendPasteUpload": { uploadId: "string", dataBase64: "string" },
  "files:finishPasteUpload": { uploadId: "string" },
  "files:abortPasteUpload": { uploadId: "string" },
  "files:openExternal": { path: "string" },
  "files:openInBrowser": { path: "string" },
  "files:resolvePath": { path: "string" },
  "files:checkMarkdownLinks": { workspaceRoot: "string", paths: "array", exact: "boolean?" },
  "files:existingPaths": { paths: "array" },
  "files:revealInFolder": { path: "string" },
  "files:saveAs": { path: "string" },
  "files:openSnippet": { text: "string", ext: "string", mode: "string" },
  "refs:get": {},
  "refs:set": { dirs: "array" },
  "refs:scopes": {},
  "refs:setScopes": { entries: "array" },
  "git:status": {},
  "git:branch": {},
  "git:log": { limit: "number?", skip: "number?", ref: "string?" },
  "git:commit": { message: "string", paths: "array", amend: "boolean?" },
  "git:diff": { path: "string", mode: "string", hash: "string?" },
  "git:push": {},
  "git:pull": { mode: "string?" },
  "git:pushPreview": {},
  "git:pushTo": { remote: "string", refspec: "string" },
  "git:messageHistory": {},
  "git:rollbackFiles": { paths: "array" },
  "git:deleteFiles": { paths: "array" },
  "git:addFiles": { paths: "array" },
  "git:ignoreAdd": { path: "string" },
  "git:diffPatch": { paths: "array" },
  "git:checkout": { branch: "string" },
  "git:checkoutForce": { branch: "string" },
  "git:checkoutSmart": { branch: "string" },
  "git:checkoutTag": { tag: "string" },
  "git:unmergedFiles": {},
  "git:conflictSource": {},
  "git:branchCreate": { name: "string", startPoint: "string?" },
  "git:branchDelete": { name: "string", force: "boolean?" },
  "git:tagCreate": { name: "string", startPoint: "string?" },
  "git:cherryPick": { hash: "string" },
  "git:revert": { hash: "string" },
  "git:merge": { branch: "string" },
  "git:rebaseOnto": { ref: "string" },
  "git:pullBranch": { remote: "string", short: "string", mode: "string" },
  "git:compareRefs": { ref: "string" },
  "git:resolveConflict": { path: "string", side: "string" },
  "git:markResolved": { path: "string" },
  "git:conflictVersions": { path: "string" },
  "git:writeConflictResolution": { path: "string", content: "string" },
  "git:resetMixed": { hash: "string" },
  "git:createPatch": { hash: "string" },
  "git:dropCommit": { hash: "string" },
  "git:squashCommit": { hashes: "array", message: "string" },
  "git:rewordCommit": { hash: "string", message: "string" },
  "git:undoSquash": { head: "string" },
  "git:cancelTask": { taskId: "string" },
  "git:squashUndoInfo": {},
  "git:commitMessages": { hashes: "array" },
  "settings:get": {},
  "settings:set": { settings: "object" },
  "config:get": {},
  "config:update": { values: "object" },
  "desktop:chromeTheme": { theme: "string", dimmed: "boolean?", skin: "string?", accent: "string?", chromeColor: "string?" },
  "find:start": { query: "string", forward: "boolean?", findNext: "boolean?" },
  "find:stop": {},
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
  "terminal:profiles": {},
  "terminal:create": { cols: "number", rows: "number", profileId: "string?" },
  "terminal:write": { id: "string", data: "string" },
  "terminal:resize": { id: "string", cols: "number", rows: "number" },
  "terminal:kill": { id: "string" },
  "complete:request": { path: "string", line: "number", column: "number", prefix: "string", suffix: "string" },
  "editor:context": { editor: "object" },
  "session:setMode": { mode: "string" },
  "updater:check": {},
  "updater:download": {},
  "updater:pause": {},
  "updater:resume": {},
  "updater:cancel": {},
  "updater:install": {},
  "announcements:list": {},
  "shell:openExternal": { url: "string" },
  "webPreview:open": { id: "string", url: "string", x: "number", y: "number", width: "number", height: "number" },
  "webPreview:resize": { id: "string", x: "number", y: "number", width: "number", height: "number" },
  "webPreview:command": { id: "string", action: "string" },
  "model:probe": { request: "object" },
  "models:catalog": {},
  "models:sendGuard": { modelId: "string" },
  "usage:report": { query: "object" },
  "automation:jobs:list": {},
  "automation:jobs:save": { jobs: "array" },
  "automation:runs:hide": { runId: "string" },
  "automation:fires:reconcile": {},
  "automation:fire:patch": { jobId: "string", fireId: "string", status: "string" },
  "mcp:list": {},
  "mcp:reload": { name: "string", authorize: "boolean?" },
  "mcp:logout": { name: "string" },
  "mcp:config": {},
  "mcp:addServer": { form: "object" },
  "mcp:removeServer": { name: "string" },
  "mcp:customList": {},
  "mcp:customSave": { text: "string" },
  "mcp:customSaveDocument": { text: "string" },
  "mcp:customDelete": { name: "string" },
  "mcp:setDisabledTools": { name: "string", disabledTools: "array" },
  "shell:openPath": { path: "string" },
  "editor:open": { workspace: "string", forceNew: "boolean?", sessionRootRunId: "string?" },
  "editor:openFile": { workspace: "string", relPath: "string", line: "number?" },
  "editor:focus": { workspace: "string", sessionRootRunId: "string?" },
  "agent:focus": { workspace: "string" },
  "window:focusAgent": {},
  "editor:list": {},
  "worktree:resolve": { workspaceRoot: "string", sessionRootRunId: "string" },
  "worktree:create": { workspaceRoot: "string" },
  "worktree:available": { workspaceRoot: "string" },
  "worktree:bind": { workspaceRoot: "string", sessionRootRunId: "string" },
  "worktree:remove": { path: "string" },
  "worktree:openWindow": { workspaceRoot: "string", sessionRootRunId: "string" },
  "skills:list": {},
  "skills:market": { refresh: "boolean?" },
  "skills:install": { id: "string", scope: "string", workspaces: "array?" },
  "skills:uninstall": { name: "string" },
  "skills:toggle": { name: "string", scope: "string", enabled: "boolean" },
  "skills:save": { text: "string", scope: "string" },
  "skills:read": { name: "string", scope: "string" },
  "skills:readMarketBody": { id: "string" },
  "skills:packContents": { id: "string" },
  "skills:readPackFile": { id: "string", rel: "string" },
  "skills:sourcesList": {},
  "skills:sourcesSave": { sources: "array" },
  "skills:syncAll": {},
  "skills:delete": { name: "string", scope: "string" },
  "skills:pickUpload": {},
  "skills:upload": { sourcePath: "string", scope: "string" },
  "skills:downloadTemplate": {},
  "plugins:market": { refresh: "boolean?" },
  "plugins:marketPage": {
    refresh: "boolean?",
    query: "string?",
    source: "string|null",
    category: "string|null",
    page: "number?",
    pageSize: "number?",
  },
  "plugins:sourcesList": {},
  "plugins:sourcesSave": { sources: "array" },
  "plugins:list": {},
  "plugins:workbench": {},
  "plugins:trustWorkbench": { id: "string", trusted: "boolean", skin: "string?" },
  "plugins:install": { id: "string", skin: "string?" },
  "plugins:probe": { ids: "array" },
  "plugins:releaseInfo": { owner: "string", repo: "string", tag: "string", asset: "string" },
  "plugins:enable": { id: "string", installDeps: "boolean?" },
  "plugins:disable": { id: "string" },
  "plugins:webExtensions": {},
  "plugins:webExtFailed": { id: "string", reason: "string" },
  "plugins:uninstall": { id: "string" },
  "plugins:readContribution": { id: "string", kind: "string", name: "string", ref: "string" },
  "plugins:pickInstall": {},
  "plugins:installPath": { sourcePath: "string", skin: "string?" },
  "plugins:openStandalone": { id: "string", standaloneId: "string?" },
  "plugins:runtime": {},
  "experts:list": {},
  "experts:setActive": { id: "string|null" },
  "experts:setEnabled": { id: "string", enabled: "boolean" },
  "experts:read": { id: "string" },
  "experts:save": { text: "string", previousId: "string?" },
  "experts:delete": { id: "string" },
  "experts:market": { refresh: "boolean?" },
  "experts:install": { id: "string" },
  "experts:readMarketBody": { id: "string" },
  "experts:readBin": { id: "string", rel: "string" },
  "experts:readSkill": { id: "string", name: "string" },
  "experts:pickUpload": {},
  "experts:precheckUpload": { sourcePath: "string" },
  "experts:upload": { sourcePath: "string", confirmOverwrite: "boolean?" },
  "experts:templates": {},
  "experts:downloadTemplates": {},
  "memory:show": { workspace: "string?", excludeSessionRoot: "string?" },
  "memory:open": { path: "string" },
  "skins:list": {},
  "skins:readCss": { id: "string" },
  "skins:preview": { id: "string", file: "string?" },
  "skins:background": { id: "string", file: "string" },
  "skins:pickInstall": {},
  "skins:install": { sourcePath: "string?", name: "string?", dataBase64: "string?" },
  "skins:delete": { id: "string" },
  "skins:openFolder": {},
  "skins:wallpapers": {},
  "skins:wallpaperUpload": {},
  "skins:wallpaper": { file: "string" },
  "skins:wallpaperDelete": { file: "string" },
  "memory:entries": { workspace: "string" },
  "memory:add": { workspace: "string", content: "string" },
  "memory:remove": { workspace: "string", id: "string" },
  "memory:replace": { workspace: "string", id: "string", content: "string" },
  "memory:saveGlobal": { text: "string" },
  "memory:defers": { workspace: "string" },
  "memory:resolveDefer": { workspace: "string", id: "string", accept: "boolean" },
  "userRules:show": { workspace: "string?" },
  "userRules:open": { path: "string" },
  "security:catalog": {},
  "security:openConfig": {},
  "desktop:permissionsStatus": {},
  "desktop:permissionsDrag": {},
  "desktop:cuApprovalsList": {},
  "desktop:cuApprovalsRemove": { key: "string" },
  "desktop:cuApprovalsSet": { key: "string", decision: "string" },
  "desktop:cuApprovalsClear": {},
  "desktop:cuModelsLoad": {},
  "desktop:cuModelsSave": {
    planner: "string",
    decide: "string",
    ground: "string",
    models: "array",
  },
  "desktop:permissionsRequest": { kind: "string" },
  "desktop:permissionsRelaunch": {},
  "security:relax": { minutes: "number" },
  "inspector:modelInteractions": { sessionRootRunId: "string", runId: "string?" },
  "inspector:memoryOps": { sessionRootRunId: "string", runId: "string?" },
  "dev:reload": { hard: "boolean?" },
  "dev:toggleDevTools": {},
  "dev:openLogs": {},
  "snip:start": {},
  // 首帧皮肤就绪；缺了这条会被 `isInvokeMethod` 当非法请求丢掉，主窗口永远等不到显示信号。
  "ui:ready": {},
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
    case "mcp:customSaveDocument":
      return typeof p.text === "string" && p.text.length <= 512_000;
    case "mcp:customSave": {
      if (typeof p.text !== "string") return false;
      if (p.previousName === undefined) return true;
      return typeof p.previousName === "string";
    }
    case "mcp:setDisabledTools": {
      if (!Array.isArray(p.disabledTools)) return false;
      return p.disabledTools.every((t) => typeof t === "string");
    }
    case "refs:set":
      return Array.isArray(p.dirs) && p.dirs.length <= 32 && p.dirs.every((d) => typeof d === "string");
    case "refs:setScopes":
      return (
        Array.isArray(p.entries) &&
        p.entries.length <= 32 &&
        p.entries.every(
          (e) =>
            e !== null &&
            typeof e === "object" &&
            typeof (e as { path?: unknown }).path === "string" &&
            ((e as { mode?: unknown }).mode === "read" || (e as { mode?: unknown }).mode === "write"),
        )
      );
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
    case "skills:readMarketBody":
      return typeof p.id === "string";
    case "skills:packContents":
      return typeof p.id === "string";
    case "skills:readPackFile":
      return typeof p.id === "string" && typeof p.rel === "string" && p.rel.length < 512;
    case "skills:sourcesSave": {
      if (!Array.isArray(p.sources) || p.sources.length > 32) return false;
      return p.sources.every(
        (s) =>
          typeof s === "object" &&
          s !== null &&
          typeof (s as SkillHubSource).name === "string" &&
          typeof (s as SkillHubSource).url === "string",
      );
    }
    case "experts:save": {
      if (typeof p.text !== "string" || p.text.length > 512_000) return false;
      if (p.previousId === undefined) return true;
      return typeof p.previousId === "string";
    }
    case "experts:read":
    case "experts:delete":
    case "experts:install":
    case "experts:readMarketBody":
      return typeof p.id === "string";
    case "experts:readBin":
      return typeof p.id === "string" && typeof p.rel === "string" && p.rel.length <= 400;
    case "experts:readSkill":
      return typeof p.id === "string" && typeof p.name === "string" && p.name.length <= 200;
    case "experts:market":
      return p.refresh === undefined || typeof p.refresh === "boolean";
    case "experts:precheckUpload":
    case "experts:upload":
      return typeof p.sourcePath === "string";
    case "skins:install":
      // 二选一：磁盘路径（选择器 / 拖入），或字节 + 文件名（粘贴、拿不到路径的拖入）。
      // base64 上限 24M 字符 ≈ 17MB 原始 zip，正常皮肤包远小于此。
      return (
        (typeof p.sourcePath === "string" && p.sourcePath.trim() !== "") ||
        (typeof p.dataBase64 === "string" &&
          p.dataBase64.length > 0 &&
          p.dataBase64.length <= 24 * 1024 * 1024 &&
          typeof p.name === "string" &&
          p.name.length <= 160)
      );
    case "skins:readCss":
    case "skins:delete":
      return typeof p.id === "string" && p.id.length <= 64;
    case "skins:wallpaper":
    case "skins:wallpaperDelete":
      return typeof p.file === "string" && p.file.length <= 160 && !p.file.includes("/") && !p.file.includes("\\");
    case "skins:background":
      return (
        typeof p.id === "string" &&
        p.id.length <= 64 &&
        typeof p.file === "string" &&
        p.file.length <= 128 &&
        !p.file.includes("/") &&
        !p.file.includes("\\")
      );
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
  if (method === "webPreview:command" && !["back", "forward", "reload", "close"].includes(p.action as string)) return null;
  if (method === "files:openSnippet") {
    const s = p as { text: string; ext: string; mode: string };
    if (s.text.length > 4_000_000) return null;
    if (!/^[a-z0-9]{1,12}$/i.test(s.ext)) return null;
    if (s.mode !== "browser" && s.mode !== "external" && s.mode !== "reveal") return null;
  }
  if (!validNested(method, p)) return null;
  return { method, params: params as InvokeParams<typeof method> } as InvokeRequest;
}

const DESKTOP_EVENT_TYPES: ReadonlySet<DesktopEvent["type"]> = new Set([
  "workspace",
  "settings",
  "terminal:data",
  "terminal:exit",
  "openFile",
  "webPreview",
  "openDiff",
  "openRunReview",
  "updater",
  "systemTheme",
  "command",
  "editor:windows",
  "snipAttach",
  "composerPrefill",
  "openPluginEntry",
  "notice",
  "pluginInstall",
]);

/** Renderer-side guard for pushed events (shape checks are minimal: the main process is trusted, the check catches version skew). */
export function decodeDesktopEvent(raw: unknown): DesktopEvent | null {
  if (raw === null || typeof raw !== "object") return null;
  const type = (raw as { type?: unknown }).type;
  if (typeof type !== "string" || !DESKTOP_EVENT_TYPES.has(type as DesktopEvent["type"])) return null;
  return raw as DesktopEvent;
}
