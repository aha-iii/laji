// `laji.plugin.toml` reader (mirrors crates/laji-plugin/src/manifest.rs).
//
// Parsing itself lives in ./toml.ts — a real scanner, not a set of regexes. This
// file only maps the parsed table onto the typed shape both processes share, and
// keeps the two sides honest: every `[[contributions.*]]` the Rust engine reads
// is represented here too. When they disagree, the model can call a tool the
// desktop side has never heard of, and the detail page shows an empty plugin.

import { parseToml, type TomlTable, type TomlValue } from "./toml";

/** Manifest shape version. Absent = 1 (every manifest written before this field). */
export const PLUGIN_SCHEMA_VERSION = 1;

export interface PluginManifest {
  /** `schema = 1`。缺省按 1 处理；未知的更小数字当 1。 */
  schema?: number;
  plugin: {
    id: string;
    name: string;
    version: string;
    min_laji?: string;
    description?: string;
  };
  permissions?: PluginPermissions;
  /** 安装前置：宿主先把这些备好，插件才真的能用。 */
  dependencies?: PluginDependency[];
  contributions?: PluginContributions;
}

/**
 * 一条安装前置。
 *
 * `id` 必须是宿主 `host-deps.ts` 白名单里的键——清单**不能**自带下载地址。
 * 让插件仓库的一句话决定装什么包，等于把供应链交给它；宿主只认自己实现过、
 * 写过验证逻辑的那几个安装器。
 */
export interface PluginDependency {
  /** 宿主已知的依赖 id，如 `cua-driver`。 */
  id: string;
  /** false = 缺了也能装，只是对应能力降级；缺省视为必需。 */
  required?: boolean;
}

/**
 * What the plugin asks the host for, declared up front so the user can read it
 * before installing. `[[contributions.tools]]` runs an arbitrary command, so a
 * manifest that only declares `network` is lying by omission — the install prompt
 * derives the real list from the contributions and compares (see plugin-store).
 */
export interface PluginPermissions {
  /** 允许访问的主机名（`*` 通配一段）。 */
  network?: string[];
  /** 会起本地进程（命令工具 / 长驻程序 / 桥）。 */
  process?: boolean;
  /** 插件目录之外可读写的路径。 */
  fs?: string[];
  /** 需要的凭据名（值存 OS keychain，不进 manifest）。 */
  secrets?: string[];
}

export interface PluginContributions {
  skills?: Array<{ path: string }>;
  mcp?: Array<{
    name: string;
    transport?: string;
    url?: string;
    command?: string;
    args?: string[];
    /** 传进子进程的环境变量；值里的 `${VAR}` 由宿主展开。 */
    env?: Record<string, string>;
  }>;
  rules?: Array<{ path: string }>;
  workbench?: Array<{ id: string; title?: string; entry?: string; skin?: string }>;
  context_layers?: Array<{ id: string; path: string; priority?: number }>;
  experts?: Array<{ id: string; path: string }>;
  /** 启动动画（全屏启动视频）。资产随应用构建产物走（`dist/splash/`）。 */
  intro?: Array<{ id: string; title?: string }>;
  /** 长驻外部程序（桌宠 / 托盘 / 后台服务）。 */
  apps?: Array<{
    id: string;
    name?: string;
    command: string;
    args?: string[];
    workdir?: string;
    autostart?: boolean;
    /**
     * 只在这些平台上启动：`darwin`、`darwin-arm64`、`win32,linux`、`*`。
     * 留空 = 全平台。一个包同时带两份产物（`bin/win32-x64/…exe` 与
     * `bin/darwin-arm64/…`）时，靠它挑条目，命令里的 `${platform}` 再拼目录。
     */
    platform?: string;
  }>;
  /**
   * 内嵌独立客户端产物：安装时解到与插件目录分离的应用目录，登记可执行入口，
   * 可脱离宿主单独启动。与 `apps`（宿主托管的长驻子进程）不同，它不挂宿主生命周期。
   */
  standalone?: Array<{
    id: string;
    name?: string;
    /** 包内产物根目录（相对插件目录），支持 `${platform}`。 */
    dir: string;
    /** 相对 `dir` 的可执行入口；留空按平台探测（`.app` / `.exe` / 二进制）。 */
    entry?: string;
    /** darwin / darwin-arm64 / win32-x64 / *；留空 = 全平台。 */
    platform?: string;
    args?: string[];
    /** Launchpad 磁贴图标名（认不出回退 `plug`）；缺省由宿主按插件选。 */
    icon?: string;
  }>;
  /** 外部命令工具：`plugin:<plugin.id>:<tool.id>`。 */
  tools?: Array<{
    id: string;
    description?: string;
    command: string;
    args?: string[];
    parameters_schema?: unknown;
    kind?: string;
    timeout_ms?: number;
  }>;
  presets?: Array<Record<string, unknown>>;
  hooks?: Array<{ event: string; command: string; args?: string[]; timeout_ms?: number }>;
  event_subscriptions?: Array<{ patterns?: string[]; command?: string; args?: string[] }>;
  prompt_sections?: Array<{ id: string; path: string; slot?: string; priority?: number }>;
}

const MANIFEST_NAME = "laji.plugin.toml";

export function pluginManifestFileName(): string {
  return MANIFEST_NAME;
}

/** Parse `laji.plugin.toml`. Throws `TomlError` (with a line number) or a validation error. */
export function parsePluginManifest(text: string): PluginManifest {
  return mapManifest(parseToml(text));
}

/** Same, but returns problems instead of throwing — for pre-install previews. */
export function tryParsePluginManifest(text: string): { manifest: PluginManifest } | { error: string } {
  try {
    return { manifest: parsePluginManifest(text) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

function mapManifest(doc: TomlTable): PluginManifest {
  const pluginTable = table(doc["plugin"]);
  const plugin: PluginManifest["plugin"] = {
    id: str(pluginTable["id"]) ?? "",
    name: str(pluginTable["name"]) ?? "",
    version: str(pluginTable["version"]) ?? "",
  };
  const minLaji = str(pluginTable["min_laji"]);
  if (minLaji !== undefined) plugin.min_laji = minLaji;
  const description = str(pluginTable["description"]);
  if (description !== undefined) plugin.description = description;

  const permissions = mapPermissions(table(doc["permissions"]));
  const dependencies = mapDependencies(doc["dependencies"]);
  const contributions = mapContributions(table(doc["contributions"]));
  const manifest: PluginManifest = { plugin };
  const schema = num(doc["schema"]);
  if (schema !== undefined) manifest.schema = schema;
  if (permissions !== undefined) manifest.permissions = permissions;
  if (dependencies !== undefined) manifest.dependencies = dependencies;
  if (contributions !== undefined) manifest.contributions = contributions;

  validateManifest(manifest);
  return manifest;
}

function mapPermissions(t: TomlTable): PluginPermissions | undefined {
  const out: PluginPermissions = {};
  const network = strList(t["network"]);
  if (network.length > 0) out.network = network;
  const fsPaths = strList(t["fs"]);
  if (fsPaths.length > 0) out.fs = fsPaths;
  const secrets = strList(t["secrets"]);
  if (secrets.length > 0) out.secrets = secrets;
  if (t["process"] === true) out.process = true;
  return Object.keys(out).length > 0 ? out : undefined;
}

function mapDependencies(value: TomlValue | undefined): PluginDependency[] | undefined {
  const rows = tables(value).flatMap((row) => {
    const id = str(row["id"]);
    if (id === undefined || id.trim() === "") return [];
    const entry: PluginDependency = { id: id.trim() };
    if (row["required"] === false) entry.required = false;
    return [entry];
  });
  return rows.length > 0 ? rows : undefined;
}

function mapContributions(t: TomlTable): PluginContributions | undefined {
  const out: PluginContributions = {};

  const skills = paths(t["skills"]);
  if (skills.length > 0) out.skills = skills;
  const rules = paths(t["rules"]);
  if (rules.length > 0) out.rules = rules;

  const mcp = tables(t["mcp"]).flatMap((row) => {
    const name = str(row["name"]);
    if (name === undefined || name.trim() === "") return [];
    const entry: NonNullable<PluginContributions["mcp"]>[number] = { name };
    assignOptional(entry, "transport", str(row["transport"]));
    assignOptional(entry, "url", str(row["url"]));
    assignOptional(entry, "command", str(row["command"]));
    const args = strList(row["args"]);
    if (args.length > 0) entry.args = args;
    const env = strMap(row["env"]);
    if (env !== undefined) entry.env = env;
    return [entry];
  });
  if (mcp.length > 0) out.mcp = mcp;

  const workbench = tables(t["workbench"]).flatMap((row) => {
    const id = str(row["id"]);
    if (id === undefined || id.trim() === "") return [];
    const entry: NonNullable<PluginContributions["workbench"]>[number] = { id };
    assignOptional(entry, "title", str(row["title"]));
    assignOptional(entry, "entry", str(row["entry"]));
    assignOptional(entry, "skin", str(row["skin"]));
    return [entry];
  });
  if (workbench.length > 0) out.workbench = workbench;

  const contextLayers = tables(t["context_layers"]).flatMap((row) => {
    const id = str(row["id"]);
    const p = str(row["path"]);
    if (id === undefined || p === undefined) return [];
    const entry: NonNullable<PluginContributions["context_layers"]>[number] = { id, path: p };
    assignOptional(entry, "priority", num(row["priority"]));
    return [entry];
  });
  if (contextLayers.length > 0) out.context_layers = contextLayers;

  const experts = tables(t["experts"]).flatMap((row) => {
    const id = str(row["id"]);
    const p = str(row["path"]);
    return id === undefined || p === undefined ? [] : [{ id, path: p }];
  });
  if (experts.length > 0) out.experts = experts;

  const intro = tables(t["intro"]).flatMap((row) => {
    const id = str(row["id"]);
    if (id === undefined || id.trim() === "") return [];
    const entry: NonNullable<PluginContributions["intro"]>[number] = { id };
    assignOptional(entry, "title", str(row["title"]));
    return [entry];
  });
  if (intro.length > 0) out.intro = intro;

  const apps = tables(t["apps"]).flatMap((row) => {
    const id = str(row["id"]);
    const command = str(row["command"]);
    if (id === undefined || command === undefined || command.trim() === "") return [];
    const entry: NonNullable<PluginContributions["apps"]>[number] = { id, command };
    assignOptional(entry, "name", str(row["name"]));
    const args = strList(row["args"]);
    if (args.length > 0) entry.args = args;
    assignOptional(entry, "workdir", str(row["workdir"]));
    assignOptional(entry, "platform", str(row["platform"]));
    const autostart = row["autostart"];
    if (typeof autostart === "boolean") entry.autostart = autostart;
    return [entry];
  });
  if (apps.length > 0) out.apps = apps;

  const standalone = tables(t["standalone"]).flatMap((row) => {
    const id = str(row["id"]);
    const dir = str(row["dir"]);
    if (id === undefined || dir === undefined || dir.trim() === "") return [];
    const entry: NonNullable<PluginContributions["standalone"]>[number] = { id, dir };
    assignOptional(entry, "name", str(row["name"]));
    assignOptional(entry, "entry", str(row["entry"]));
    assignOptional(entry, "platform", str(row["platform"]));
    assignOptional(entry, "icon", str(row["icon"]));
    const args = strList(row["args"]);
    if (args.length > 0) entry.args = args;
    return [entry];
  });
  if (standalone.length > 0) out.standalone = standalone;

  const tools = tables(t["tools"]).flatMap((row) => {
    const id = str(row["id"]);
    const command = str(row["command"]);
    if (id === undefined || command === undefined || command.trim() === "") return [];
    const entry: NonNullable<PluginContributions["tools"]>[number] = { id, command };
    assignOptional(entry, "description", str(row["description"]));
    const args = strList(row["args"]);
    if (args.length > 0) entry.args = args;
    if (row["parameters_schema"] !== undefined) entry.parameters_schema = row["parameters_schema"];
    assignOptional(entry, "kind", str(row["kind"]));
    assignOptional(entry, "timeout_ms", num(row["timeout_ms"]));
    return [entry];
  });
  if (tools.length > 0) out.tools = tools;

  const hooks = tables(t["hooks"]).flatMap((row) => {
    const event = str(row["event"]);
    const command = str(row["command"]);
    if (event === undefined || command === undefined) return [];
    const entry: NonNullable<PluginContributions["hooks"]>[number] = { event, command };
    const args = strList(row["args"]);
    if (args.length > 0) entry.args = args;
    assignOptional(entry, "timeout_ms", num(row["timeout_ms"]));
    return [entry];
  });
  if (hooks.length > 0) out.hooks = hooks;

  const promptSections = tables(t["prompt_sections"]).flatMap((row) => {
    const id = str(row["id"]);
    const p = str(row["path"]);
    if (id === undefined || p === undefined) return [];
    const entry: NonNullable<PluginContributions["prompt_sections"]>[number] = { id, path: p };
    assignOptional(entry, "slot", str(row["slot"]));
    assignOptional(entry, "priority", num(row["priority"]));
    return [entry];
  });
  if (promptSections.length > 0) out.prompt_sections = promptSections;

  const presets = tables(t["presets"]);
  if (presets.length > 0) out.presets = presets;

  return Object.keys(out).length > 0 ? out : undefined;
}

function validateManifest(m: PluginManifest): void {
  const id = m.plugin.id.trim();
  if (id === "") throw new Error("plugin.id is required (reverse-DNS form)");
  if (!id.includes(".")) throw new Error(`plugin.id invalid: ${id} (reverse-DNS form required)`);
  if (id.length > 128) throw new Error(`plugin.id too long: ${id.length} chars`);
  if (m.plugin.version.trim() === "") throw new Error("plugin.version is required");

  const seen = new Set<string>();
  for (const dep of m.dependencies ?? []) {
    if (seen.has(dep.id)) throw new Error(`duplicate dependency: ${dep.id}`);
    seen.add(dep.id);
  }
}

// --- tomllib value helpers -------------------------------------------------

function table(value: TomlValue | undefined): TomlTable {
  return value !== undefined && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function tables(value: TomlValue | undefined): TomlTable[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is TomlTable => typeof v === "object" && v !== null && !Array.isArray(v));
}

function str(value: TomlValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: TomlValue | undefined): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function strList(value: TomlValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string");
}

function strMap(value: TomlValue | undefined): Record<string, string> | undefined {
  const t = table(value);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(t)) if (typeof v === "string") out[k] = v;
  return Object.keys(out).length > 0 ? out : undefined;
}

function paths(value: TomlValue | undefined): Array<{ path: string }> {
  return tables(value).flatMap((row) => {
    const p = str(row["path"]);
    return p === undefined || p.trim() === "" ? [] : [{ path: p }];
  });
}

function assignOptional<T extends object, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
  if (value !== undefined) target[key] = value;
}

// --- destination names (unchanged ABI: files already on disk use these) -----

export function ruleDestFileName(pluginId: string, sourcePath: string): string {
  const base = sourcePath.replace(/\\/g, "/").split("/").pop() ?? "rule.mdc";
  const safeId = pluginId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return `${safeId}--${base}`;
}

export function expertDestFileName(pluginId: string, expertId: string): string {
  const safePlugin = pluginId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const safeExpert = expertId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return `${safePlugin}--${safeExpert}.md`;
}

export function contextLayerDestFileName(pluginId: string, layerId: string): string {
  const safePlugin = pluginId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const safeLayer = layerId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return `${safePlugin}--${safeLayer}.md`;
}
