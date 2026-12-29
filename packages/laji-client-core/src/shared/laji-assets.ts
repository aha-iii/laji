// 用户级 Laji 资产（数据/配置根、技能、专家）在 TypeScript 侧的**唯一**实现。
//
// 两侧列表对不上的根因就是各宿主各写一份：Agent 主进程拼 `%LOCALAPPDATA%\laji`，
// Code 扩展另扫 `<ws>/.cursor/skills`（引擎明确忽略该目录），于是同一个技能一边
// 看得见、一边看不见。路径与发现规则从此只在这里定义；宿主只允许调用这里的函数。
//
// 镜像的 Rust SSOT（改这里之前先改那边，或两边同时改）：
// · `crates/laji-core/src/config.rs`     config_dir() / config_file_path()
// · `crates/laji-core/src/user_rules.rs` 工作区 `.laji/skills`、全局 `<config_dir>/skills`
// · `crates/laji-context/src/skills.rs`  discover_skills()：工作区同名覆盖全局、
//   `skills-registry.json` 的 `overrides["<scope>:<name>"].enabled === false` 跳过、
//   没有 `description` 的技能不注入（模型看不见，UI 也不该列）。
//
// 专家清单同样只有一份：`<config_dir>/experts/*.md`（`id` / `name` / `description` /
// `kind:` / `team:` 五行）+ `experts-registry.json` 的 `enabledIds`。专家的完整解析
// （persona、团队拓扑、上传校验）仍归 `apps/laji-agent/src/shared/expert-format.ts`。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { ComposerExpertOption, ComposerSkillOption } from "./model";

/** 工作区内 Laji 元数据目录（同 `laji_core::user_rules::LAJI_DIR`）。 */
export const LAJI_DIR = ".laji";
/** 工作区技能目录名：`<ws>/.laji/skills`。**不是** `.cursor/skills`（引擎不认）。 */
export const SKILLS_DIR_NAME = "skills";
export const EXPERTS_DIR_NAME = "experts";
export const USER_RULES_DIR_NAME = "rules";
export const SKILLS_REGISTRY_FILE = "skills-registry.json";
export const EXPERTS_REGISTRY_FILE = "experts-registry.json";
export const CONFIG_FILE_NAME = "config.toml";

/**
 * 本地数据/配置根，daemon 与所有客户端共用：
 * `$LAJI_CONFIG_DIR` → `$LAJI_DATA_DIR` → `%LOCALAPPDATA%\laji`（win32）
 * → `$HOME/.local/share/laji`。同 `laji_core::config::config_dir()`。
 */
export function lajiRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  const override = env.LAJI_CONFIG_DIR?.trim() || env.LAJI_DATA_DIR?.trim() || "";
  if (override !== "") return override;
  if (platform === "win32") {
    const local = env.LOCALAPPDATA?.trim() || "";
    const profile = env.USERPROFILE?.trim() || "";
    const root = local !== "" ? local : profile !== "" ? path.win32.join(profile, "AppData", "Local") : os.tmpdir();
    return path.win32.join(root, "laji");
  }
  return path.join(home, ".local", "share", "laji");
}

/** `<lajiRoot>/config.toml`；MCP server 与模型 profile 的落盘位置。 */
export function daemonConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  return path.join(lajiRoot(env, platform, home), CONFIG_FILE_NAME);
}

/** 全局技能目录：`<lajiRoot>/skills`。 */
export function globalSkillsDir(root: string = lajiRoot()): string {
  return path.join(root, SKILLS_DIR_NAME);
}

/** 全局专家目录：`<lajiRoot>/experts`。 */
export function globalExpertsDir(root: string = lajiRoot()): string {
  return path.join(root, EXPERTS_DIR_NAME);
}

/** 技能启停台账：`<lajiRoot>/skills-registry.json`。 */
export function skillsRegistryPath(root: string = lajiRoot()): string {
  return path.join(root, SKILLS_REGISTRY_FILE);
}

/** 专家启停台账：`<lajiRoot>/experts-registry.json`。 */
export function expertsRegistryPath(root: string = lajiRoot()): string {
  return path.join(root, EXPERTS_REGISTRY_FILE);
}

/** 工作区技能目录：`<ws>/.laji/skills`。 */
export function workspaceSkillsDir(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), LAJI_DIR, SKILLS_DIR_NAME);
}

/** 工作区规则目录：`<ws>/.laji/rules`。 */
export function workspaceUserRulesDir(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), LAJI_DIR, USER_RULES_DIR_NAME);
}

// ---------------------------------------------------------------------------
// SKILL.md
// ---------------------------------------------------------------------------

export interface SkillFrontMatter {
  name: string;
  description: string;
}

/** 一段 SKILL.md 的 front matter 原文；没有则 null。同 `skills.rs::split_front_matter`。 */
function frontMatterBlock(raw: string): string | null {
  const trimmed = raw.replace(/^\uFEFF/, "").replace(/^\s+/, "");
  if (!trimmed.startsWith("---")) return null;
  const rest = trimmed.slice(3).replace(/^\r?\n/, "");
  const end = rest.indexOf("\n---");
  if (end < 0) return null;
  return rest.slice(0, end);
}

/**
 * 取 front matter 的一个字段。折叠块（`>-` / `>` / `|`）按行拼空格，
 * 与 `skills.rs::parse_front_field` 一致——否则带长描述的技能会被读成字面量 ">-"。
 */
function frontField(block: string, field: string): string | null {
  const prefix = `${field}:`;
  const lines = block.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith(prefix)) continue;
    const rest = line.slice(prefix.length).trim();
    if (rest === ">-" || rest === ">" || rest === "|" || rest === ">- ") {
      const parts: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j]!;
        if (!next.startsWith(" ") && !next.startsWith("\t")) break;
        parts.push(next.trim());
      }
      return parts.join(" ");
    }
    return rest;
  }
  return null;
}

function stripQuotes(value: string): string {
  return value.replace(/^["']|["']$/g, "");
}

/** 解析 `SKILL.md` 的 `name` / `description`；缺 `name` 返回 null。 */
export function readSkillFrontMatter(raw: string): SkillFrontMatter | null {
  const block = frontMatterBlock(raw);
  if (block === null) return null;
  const name = frontField(block, "name");
  if (name === null || name.trim() === "") return null;
  return { name: stripQuotes(name.trim()), description: stripQuotes((frontField(block, "description") ?? "").trim()) };
}

// ---------------------------------------------------------------------------
// 技能发现
// ---------------------------------------------------------------------------

export interface DiscoveredSkill {
  name: string;
  description: string;
  /** `SKILL.md` 的绝对路径。 */
  path: string;
  scope: "workspace" | "global";
}

export interface ListSkillsOptions {
  workspaceRoot?: string | null;
  /** 数据根覆盖（测试用）；默认 `lajiRoot()`。 */
  root?: string;
  /** true = 也返回 `skills-registry.json` 里被停用的技能（技能库页面要管它们）。 */
  includeDisabled?: boolean;
}

function readDisabledSkillKeys(root: string): Set<string> {
  const disabled = new Set<string>();
  const text = readIfExists(skillsRegistryPath(root));
  if (text === null) return disabled;
  try {
    const doc = JSON.parse(text) as { overrides?: Record<string, { enabled?: boolean }> };
    for (const [key, value] of Object.entries(doc.overrides ?? {})) {
      if (value?.enabled === false) disabled.add(key);
    }
  } catch {
    // 台账坏了不该让技能整批消失：按「全部启用」继续，用户可在技能页重写台账。
  }
  return disabled;
}

function scanSkillsDir(dir: string, scope: DiscoveredSkill["scope"], disabled: Set<string>): DiscoveredSkill[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: DiscoveredSkill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillMd = path.join(dir, entry.name, "SKILL.md");
    const raw = readIfExists(skillMd);
    if (raw === null) continue;
    const front = readSkillFrontMatter(raw);
    if (front === null) continue;
    if (disabled.has(`${scope}:${front.name}`)) continue;
    // 没有 description 的技能模型看不到（引擎同样丢弃），列出来只会变成点不动的死条目。
    if (front.description.trim() === "") continue;
    out.push({ name: front.name, description: front.description, path: skillMd, scope });
  }
  return out;
}

/**
 * 生效技能：工作区 `<ws>/.laji/skills` 优先，全局 `<root>/skills` 补同名以外。
 * 与 `laji-context::discover_skills` 同一套规则。
 */
export function discoverSkills(opts: ListSkillsOptions = {}): DiscoveredSkill[] {
  const root = opts.root ?? lajiRoot();
  const disabled = opts.includeDisabled === true ? new Set<string>() : readDisabledSkillKeys(root);
  const out: DiscoveredSkill[] = [];
  const workspaceRoot = opts.workspaceRoot ?? null;
  const wsDir = workspaceRoot ? workspaceSkillsDir(workspaceRoot) : null;
  if (wsDir !== null) out.push(...scanSkillsDir(wsDir, "workspace", disabled));
  const seen = new Set(out.map((s) => s.name));
  const globalDir = globalSkillsDir(root);
  if (globalDir !== wsDir) {
    for (const skill of scanSkillsDir(globalDir, "global", disabled)) {
      if (seen.has(skill.name)) continue;
      seen.add(skill.name);
      out.push(skill);
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/** Composer / 工作区菜单用的技能条目（与 `discoverSkills` 同一份结果）。 */
export function listComposerSkills(opts: ListSkillsOptions = {}): ComposerSkillOption[] {
  const seen = new Map<string, ComposerSkillOption>();
  for (const skill of discoverSkills(opts)) {
    if (seen.has(skill.name)) continue;
    seen.set(skill.name, { name: skill.name, description: skill.description || skill.name });
  }
  return [...seen.values()];
}

// ---------------------------------------------------------------------------
// 专家
// ---------------------------------------------------------------------------

export interface UserExperts {
  experts: ComposerExpertOption[];
  /** `experts-registry.json` 的 `enabledIds`；composer 的已选集合。 */
  enabledIds: string[];
}

function readEnabledExpertIds(root: string): string[] {
  const text = readIfExists(expertsRegistryPath(root));
  if (text === null) return [];
  try {
    const doc = JSON.parse(text) as { enabledIds?: unknown; activeId?: unknown };
    if (Array.isArray(doc.enabledIds)) return doc.enabledIds.filter((x): x is string => typeof x === "string");
    // 旧版单选拔尖：迁移时机在 Agent 侧，这里只读不写。
    return typeof doc.activeId === "string" && doc.activeId !== "" ? [doc.activeId] : [];
  } catch {
    return [];
  }
}

export interface ListExpertsOptions {
  root?: string;
}

/**
 * 已安装专家：`<root>/experts/*.md`。团队成员的 `.md`（front matter 带 `team:`）是
 * 给 `subagent(agent: <member-id>)` 解析用的，不在这里列。
 */
export function listComposerExperts(opts: ListExpertsOptions = {}): UserExperts {
  const root = opts.root ?? lajiRoot();
  const enabledIds = readEnabledExpertIds(root);
  const dir = globalExpertsDir(root);
  const experts: ComposerExpertOption[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return { experts, enabledIds };
  }
  for (const fileName of names) {
    if (!fileName.endsWith(".md")) continue;
    const raw = readIfExists(path.join(dir, fileName));
    if (raw === null) continue;
    const block = frontMatterBlock(raw);
    if (block === null) continue;
    const id = stripQuotes((frontField(block, "id") ?? "").trim());
    if (id === "") continue;
    // `team: <owner>` = 团队成员文件，不是可独立选择的专家。
    if ((frontField(block, "team") ?? "").trim() !== "") continue;
    const description = stripQuotes((frontField(block, "description") ?? "").trim());
    experts.push({
      id,
      name: stripQuotes((frontField(block, "name") ?? id).trim()) || id,
      description: description || id,
      kind: (frontField(block, "kind") ?? "").trim() === "team" ? "team" : "expert",
    });
  }
  experts.sort((a, b) => a.name.localeCompare(b.name));
  return { experts, enabledIds };
}

function readIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    return null;
  }
}
