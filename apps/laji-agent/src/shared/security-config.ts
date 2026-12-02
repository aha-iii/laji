// Upsert Desktop-managed security keys into the daemon `config.toml`.
//
// Two regions are managed, and only these two — every other byte of the file is
// preserved so hand-written comments and unrelated sections survive:
//
//   1. `[permissions]`  — `network_confirm` / `network_allow_domains` (marker pair
//      inside the section; user keys `mode` / `allow` / `deny` are untouched).
//   2. `[security]`     — the whole section and its sub-tables. Unified because the
//      daemon parses it as one typed struct (`laji_core::SecuritySection`); a partial
//      merge would risk leaving a stale sub-table that contradicts the new one.
//
// `settings.json` is the source of truth; this file is derived on save and at startup.

import { tomlString } from "./mcp-config";

const MARKER_BEGIN = "# >>> laji-security (managed by Laji Desktop)";
const MARKER_END = "# <<< laji-security";
const SEC_BEGIN = "# >>> laji-security:section (managed by Laji Desktop)";
const SEC_END = "# <<< laji-security:section";

/** Mirrors `laji_policy::DomainRule::parse` — keep both sides in sync. */
export function normalizeAllowDomain(raw: string): string | null {
  let s = raw.trim().toLowerCase();
  if (s.startsWith("http://")) s = s.slice("http://".length);
  else if (s.startsWith("https://")) s = s.slice("https://".length);
  if (s === "") return null;
  if (/[/?#:\s]/.test(s)) return null;
  const host = s.replace(/\.+$/, "");
  if (host === "") return null;
  if (host.includes("*") && !host.startsWith("*.")) return null;
  if (host.startsWith("*.")) {
    const sub = host.slice(2);
    if (sub === "" || sub.includes("*")) return null;
    return host;
  }
  return host;
}

/**
 * 归一化用户在设置页输入的**一条**放行 / 拒绝规则。
 *
 * 与 `laji_security::rules::normalize_input` 逐字对应（含大小写策略），改一侧必须改另一侧。
 * 缺命名空间时补 `shell:`——让用户手打 `tool:` 这种内部枚举是界面失职。
 */
export function normalizeRuleInput(raw: string): string | null {
  const s = raw.trim();
  if (s === "") return null;
  if (/[\r\n\0]/.test(s)) return null;
  const lower = s.toLowerCase();
  for (const ns of ["tool:", "shell:"]) {
    if (lower.startsWith(ns)) {
      const body = s.slice(ns.length).trim();
      return body === "" ? null : `${ns}${body}`;
    }
  }
  return `shell:${s}`;
}

export interface NetworkSecurityPolicy {
  /** 联网工具需要手动确认；默认 true。 */
  networkConfirm: boolean;
  /** 联网免确认域名白名单（已归一化）。 */
  networkAllowDomains: readonly string[];
  /**
   * 「始终放行」的命令 / 工具规则，写入 `[permissions].allow`。
   *
   * `undefined` = 尚未接管：既不写出也不删除该键，用户手写在 config.toml 里的规则
   * 原样保留（首次启动会从文件里读回来再由设置页接管，见 `readPermissionRules`）。
   */
  allowRules?: readonly string[];
  /** 「始终拒绝」的自定义部分，写入 `[permissions].deny`；内置硬拒不可增删。 */
  denyRules?: readonly string[];
}

/**
 * 单条闸门的开关；关掉即整类判定不再生效（默认全开）。
 *
 * 设置页**不暴露**这几个总开关：它们是留给运维/高级用户在 `settings.json` 里改的逃生口。
 * 把「关掉受保护路径判定」放进界面，等于给了一个能解除全部门控的按钮，与「命中即拒绝、
 * 无法解除」的产品口径直接冲突。界面上的逐项开关（供应链 5 项、系统操作 3 项…）已经能
 * 表达同样的意图，且每一项都看得懂。
 */
export interface SecurityGateToggles {
  /** 出厂硬拒清单；命中即拒绝。 */
  hardDeny: boolean;
  /** Agent 自身配置（`.laji/hooks.toml`、`config.toml`…）不可改写。 */
  selfProtect: boolean;
  /** 受保护路径（系统目录 / 凭据 / 启动项）。 */
  protectedPaths: boolean;
  /** 联网执行脚本、装包脚本、提交钩子、定时任务、开机自启。 */
  supplyChain: boolean;
  /** 提权、装卸系统软件、改系统环境变量。 */
  systemOps: boolean;
  /** 主动外发数据。 */
  egress: boolean;
  /** Run 级批量删除阈值。 */
  deleteBudget: boolean;
}

export interface SecurityDeleteBudget {
  /** 一次任务内累计删除的文件数上限；0 = 不限制。 */
  maxFilesPerRun: number;
  /** 超限后的处理：`confirm` 弹确认，`deny` 直接拒绝。 */
  enforcement: "confirm" | "deny" | "allow";
}

export interface SecuritySupplyChain {
  /** 联网下载后执行脚本。 */
  netScript: boolean;
  /** 装包 / 构建时自动执行的脚本。 */
  pkgScript: boolean;
  /** 写 git 钩子（下次提交自动执行）。 */
  gitHook: boolean;
  /** 定时任务（crontab / schtasks / systemd timer）。 */
  cronTask: boolean;
  /** 开机自启与登录脚本。 */
  autoStart: boolean;
}

export interface SecuritySystemOps {
  /** 提权到管理员 / 最高权限。 */
  privilege: boolean;
  /** 全局安装或卸载系统软件。 */
  sysPkg: boolean;
  /** 修改系统环境变量（影响所有程序）。 */
  envVar: boolean;
}

export interface SecurityEgress {
  /** 出现上传动作时确认一次。 */
  outboundConfirm: boolean;
}

/** 新任务默认的文件边界。 */
export type FileScope = "workspace" | "read_only" | "unrestricted";
/** 扩展与技能的可加载来源。 */
export type ExtSource = "local" | "signed" | "all";

/** `[security]` 段；字段与 `laji_security::SecurityPolicy` 一一对应。 */
export interface SecuritySectionPolicy {
  /** 受保护路径是否也拦「读」；默认 false（读 `~/.ssh` 做排查是常见动作）。 */
  protectReads: boolean;
  gates: SecurityGateToggles;
  /** 用户追加的受保护路径。只加严：无法解除内置清单。 */
  protectedExtra: readonly string[];
  deleteBudget: SecurityDeleteBudget;
  supplyChain: SecuritySupplyChain;
  systemOps: SecuritySystemOps;
  egress: SecurityEgress;
  /** 新任务默认的文件边界；会话内的沙箱档位可临时覆盖。 */
  fileScope: FileScope;
  /** 工作区内的写入 / 改名 / 删除免确认（受保护路径仍拒绝）。 */
  autoEdit: boolean;
  /** 删除默认移入回收站，可回滚。 */
  trashFirst: boolean;
  /** 允许联网搜索 / 抓取；关闭后这两类工具不可用。 */
  networkTools: boolean;
  /** 外部工具逐个授权：首次调用需确认。 */
  mcpGrant: boolean;
  /** 是否信任外部工具自报的「只读」标注。该标注可伪造，默认不信任。 */
  trustMcpReadonly: boolean;
  /** 扩展与技能的可加载来源。 */
  extSource: ExtSource;
  /** 本机审计日志保留天数；0 = 永久。 */
  auditKeepDays: number;
}

/**
 * 命令子进程的隔离方式。
 *
 * `platform` 是客户端语义：**不写** `[runtime.subagent].sandbox`，由 daemon 按平台取
 * 默认（Linux `linux_bwrap`、其余 `none`）。其余四个值即该键的字面取值。
 */
export type ShellIsolation = "platform" | "linux_bwrap" | "windows_job" | "docker_exec" | "none";

/**
 * 写入 daemon 配置所需的全量安全策略。
 *
 * 设置页是**一个**页面，但它管的键分布在四个段里：`[permissions]`（联网确认）、
 * `[runtime.subagent]`（命令隔离）、`[daemon]`（审计开关）、`[security]`（其余全部）。
 * 分开写是因为这几个键各有归属，硬搬到 `[security]` 会造出两份真相。
 */
export type DesktopSecurityPolicy = NetworkSecurityPolicy &
  SecuritySectionPolicy & {
    /** → `[runtime.subagent].sandbox` */
    shellIsolation: ShellIsolation;
    /** → `[daemon].audit_log` */
    auditLog: boolean;
    /** → `[daemon].state_keep_days`；省略 = 30 天（与 daemon 侧默认一致），0 = 永不删。 */
    stateKeepDays?: number;
  };

export interface ConfigSyncResult {
  text: string;
  changed: boolean;
}

/** Alias kept for the `[permissions]`-only callers and tests. */
export type PermissionsSyncResult = ConfigSyncResult;

/**
 * 校验并归一化一条用户追加的受保护路径。
 *
 * 拒绝「匹配一切」的写法（`*`、`/`、`~`）：它们会把整个磁盘变成受保护路径，
 * 之后连正常写文件都会被拒，用户只会看到 Agent「莫名其妙不能用」。
 * 返回 `null` = 非法，由写入侧报错。
 */
export function normalizeProtectedPath(raw: string): string | null {
  const s = raw.trim();
  if (s === "") return null;
  if (/[\r\n\0]/.test(s)) return null;
  if (["*", "**", "/", "\\", "~", ".", "..", "./"].includes(s)) return null;
  if (/^[*\\/]+$/.test(s)) return null;
  return s;
}

/**
 * `[daemon].state_keep_days` 的默认值：30 天。
 *
 * 与 `DaemonSection::default()` 保持一致：`run_events` 只增不减，一轮长任务就能写十几万行，
 * 库涨到十 GB 后任何重查询都会把界面拖成未响应，所以默认不让历史无限堆积。
 */
export const DEFAULT_STATE_KEEP_DAYS = 30;

/** daemon 返回的只读安全清单，设置页展示用。 */
export interface SecurityCatalogView {
  /** 当前生效的受保护路径分组（含用户追加组 `user_added`）。 */
  protectedGroups: { id: string; label: string; entries: string[] }[];
  /** 出厂硬拒清单：命中即拒绝，不可被任何规则或档位解除。 */
  hardDeny: string[];
}

export const DEFAULT_SECURITY_SECTION: SecuritySectionPolicy = {
  protectReads: false,
  gates: {
    hardDeny: true,
    selfProtect: true,
    protectedPaths: true,
    supplyChain: true,
    systemOps: true,
    egress: true,
    deleteBudget: true,
  },
  protectedExtra: [],
  deleteBudget: { maxFilesPerRun: 20, enforcement: "confirm" },
  supplyChain: { netScript: true, pkgScript: true, gitHook: true, cronTask: true, autoStart: true },
  systemOps: { privilege: true, sysPkg: true, envVar: true },
  egress: { outboundConfirm: true },
  fileScope: "workspace",
  autoEdit: false,
  trashFirst: true,
  networkTools: true,
  mcpGrant: true,
  trustMcpReadonly: false,
  extSource: "local",
  auditKeepDays: 30,
};

/** Replace or insert the managed keys inside `[permissions]`; other keys and sections are preserved. */
export function syncPermissionsKeys(current: string | null, policy: NetworkSecurityPolicy): ConfigSyncResult {
  if (current === null || current.trim() === "") {
    const lines = ["[permissions]", ...renderManagedLines(policy)];
    return { text: `${lines.join("\n")}\n`, changed: true };
  }

  const lines = current.replace(/\r\n/g, "\n").split("\n");
  // Strip stale markers from previous writes (they may sit anywhere in the file).
  const cleaned = lines.filter((l) => l.trim() !== MARKER_BEGIN && l.trim() !== MARKER_END);
  const adopted = rulesAdopted(policy);

  const headerIdx = cleaned.findIndex((l) => /^\s*\[permissions\]\s*(#.*)?$/.test(l));
  let next: string[];
  if (headerIdx >= 0) {
    // Remove previous managed keys inside the section (user's other keys survive).
    let sectionEnd = cleaned.length;
    for (let i = headerIdx + 1; i < cleaned.length; i++) {
      if (/^\s*\[/.test(cleaned[i]!)) {
        sectionEnd = i;
        break;
      }
    }
    const body = cleaned.slice(headerIdx + 1, sectionEnd).filter((l) => !isManagedPermissionKey(l, adopted));
    next = [...cleaned.slice(0, headerIdx + 1), ...renderManagedLines(policy), ...body, ...cleaned.slice(sectionEnd)];
  } else {
    const trimmed = [...cleaned];
    while (trimmed.length > 0 && trimmed[trimmed.length - 1]!.trim() === "") trimmed.pop();
    next = [...trimmed, "", "[permissions]", ...renderManagedLines(policy)];
  }

  const text = `${next.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "")}\n`;
  const changed = normalizeTail(current) !== normalizeTail(text);
  return { text, changed };
}

/**
 * Full rewrite of `[security]` from Desktop settings.
 *
 * The whole region goes, not just the keys we know about: the daemon parses this section as one
 * typed struct with `#[serde(default)]`, so a leftover `[security.gates]` from an older write
 * would silently blend with the new one. Rewriting the region keeps the file a pure function of
 * `settings.json`. `[permissions]` and everything outside `[security*]` is left untouched.
 */
export function syncSecuritySection(current: string | null, policy: SecuritySectionPolicy): ConfigSyncResult {
  const base = current ?? "";
  const lines = stripSecurityRegion(base.replace(/\r\n/g, "\n").split("\n"));
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  const next = lines.length === 0 ? renderSecurityBlock(policy) : [...lines, "", ...renderSecurityBlock(policy)];
  const text = `${next.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "")}\n`;
  return { text, changed: normalizeTail(base) !== normalizeTail(text) };
}

/**
 * 一次写全四个段落：`[permissions]` 托管键、`[runtime.subagent].sandbox`、
 * `[daemon].audit_log`、整段 `[security]`。前三者按键合并（段内其他键与会话级覆盖项
 * 原样保留），最后一个整段重写（原因见 [`syncSecuritySection`]）。
 */
export function syncSecurityConfig(current: string | null, policy: DesktopSecurityPolicy): ConfigSyncResult {
  let text = syncPermissionsKeys(current, policy).text;
  // 「跟随系统」= 删掉托管键，把决定权还给 daemon 的平台默认值。
  const sandboxLines =
    policy.shellIsolation === "platform" ? [] : [`sandbox = ${tomlString(policy.shellIsolation)}`];
  text = syncSectionKeys(text, "runtime.subagent", (l) => /^\s*sandbox\s*=/.test(l), sandboxLines);
  const keepDays = Math.max(0, Math.round(policy.stateKeepDays ?? DEFAULT_STATE_KEEP_DAYS));
  text = syncSectionKeys(text, "daemon", (l) => /^\s*(audit_log|state_keep_days)\s*=/.test(l), [
    `audit_log = ${policy.auditLog ? "true" : "false"}`,
    `state_keep_days = ${keepDays}`,
  ]);
  return syncSecuritySection(text, policy);
}

/**
 * 在 `[section]` 里替换受管键，其他键与缩进原样保留。
 *
 * 与 `[security]` 的整段重写不同：`[runtime]` / `[daemon]` 里还有一批会话级与其他
 * 子系统的键，整段重写会把它们一并抹掉。段落不存在时追加到文件末尾。
 */
function syncSectionKeys(
  current: string,
  section: string,
  isManaged: (line: string) => boolean,
  renderedLines: readonly string[],
): string {
  const lines = current.replace(/\r\n/g, "\n").split("\n");
  const escaped = section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headerRe = new RegExp(`^\\s*\\[${escaped}\\]\\s*(#.*)?$`);
  const headerIdx = lines.findIndex((l) => headerRe.test(l));
  let next: string[];
  if (headerIdx < 0) {
    // 没有段、也没有要写的键 → 不要为了「删除托管键」凭空造一个空段出来。
    if (renderedLines.length === 0) return current;
    const trimmed = [...lines];
    while (trimmed.length > 0 && trimmed[trimmed.length - 1]!.trim() === "") trimmed.pop();
    next = [...trimmed, "", `[${section}]`, ...renderedLines];
  } else {
    let end = lines.length;
    for (let i = headerIdx + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i]!)) {
        end = i;
        break;
      }
    }
    const body = lines.slice(headerIdx + 1, end).filter((l) => !isManaged(l));
    next = [...lines.slice(0, headerIdx + 1), ...renderedLines, ...body, ...lines.slice(end)];
  }
  return `${next.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "")}\n`;
}

function normalizeTail(t: string | null): string {
  return (t ?? "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

/** `allow` / `deny` 只有在**已被接管**（`undefined` 之外）时才允许被替换。 */
function rulesAdopted(policy: NetworkSecurityPolicy): boolean {
  return policy.allowRules !== undefined || policy.denyRules !== undefined;
}

function isManagedPermissionKey(line: string, adopted: boolean): boolean {
  if (/^\s*network_confirm\s*=/.test(line) || /^\s*network_allow_domains\s*=/.test(line)) return true;
  if (!adopted) return false;
  return /^\s*allow\s*=/.test(line) || /^\s*deny\s*=/.test(line);
}

/**
 * 从既有 `config.toml` 里读回 `[permissions].allow` / `.deny`。
 *
 * 存在的意义是**接管**：设置页一旦开始维护这两个键，第一次保存就会把它们替换成
 * settings.json 里的值。用户手写在配置里的规则必须先被读进 settings，否则会被静默抹掉。
 * 返回 `null` = 两个键都不存在（没有需要接管的东西）。
 */
export function readPermissionRules(current: string | null): { allow: string[]; deny: string[] } | null {
  if (current === null) return null;
  const lines = current.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => /^\s*\[permissions\]\s*(#.*)?$/.test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  const body = lines.slice(start + 1, end);
  const pick = (key: string): string[] | null => {
    const line = body.find((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
    if (line === undefined) return null;
    const value = line.slice(line.indexOf("=") + 1);
    return parseTomlStringArray(value) ?? parseTomlStringArray(value.replace(/#.*$/, ""));
  };
  const allow = pick("allow");
  const deny = pick("deny");
  if (allow === null && deny === null) return null;
  return { allow: allow ?? [], deny: deny ?? [] };
}

/** 只解析 `["a", "b"]` 这一种形态；解析不出来返回 `null`（调用方保留原文，不猜）。 */
function parseTomlStringArray(raw: string): string[] | null {
  const s = raw.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return null;
  const inner = s.slice(1, -1);
  const out: string[] = [];
  let buf = "";
  let quote: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (quote !== null) {
      if (c === "\\" && quote === '"') {
        i += 1;
        if (i < inner.length) buf += inner[i]!;
        continue;
      }
      if (c === quote) {
        quote = null;
        continue;
      }
      buf += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === ",") {
      if (buf.trim() !== "") out.push(buf.trim());
      buf = "";
      continue;
    }
    buf += c;
  }
  if (buf.trim() !== "") out.push(buf.trim());
  return out;
}

function renderManagedLines(policy: NetworkSecurityPolicy): string[] {
  const domains = policy.networkAllowDomains.filter((d) => normalizeAllowDomain(d) !== null);
  const lines = [
    MARKER_BEGIN,
    `network_confirm = ${policy.networkConfirm ? "true" : "false"}`,
    `network_allow_domains = [${domains.map(tomlString).join(", ")}]`,
  ];
  // 规则列表：未接管时不写（写了就等于把用户手写的那份抹成空）。
  if (policy.allowRules !== undefined || policy.denyRules !== undefined) {
    const rules = (list: readonly string[] | undefined) =>
      (list ?? [])
        .map((r) => normalizeRuleInput(r))
        .filter((r): r is string => r !== null)
        .map(tomlString)
        .join(", ");
    lines.push(`allow = [${rules(policy.allowRules)}]`);
    lines.push(`deny = [${rules(policy.denyRules)}]`);
  }
  lines.push(MARKER_END);
  return lines;
}

/** Drop managed markers and every `[security]` / `[security.*]` table region. */
function stripSecurityRegion(lines: readonly string[]): string[] {
  const kept: string[] = [];
  let inside = false;
  for (const line of lines) {
    const t = line.trim();
    if (t === SEC_BEGIN || t === SEC_END) continue;
    if (/^\[/.test(t)) {
      inside = /^\[security(\]|\.)/.test(t);
      if (inside) continue;
    }
    if (!inside) kept.push(line);
  }
  return kept;
}

function renderSecurityBlock(p: SecuritySectionPolicy): string[] {
  const b = (v: boolean) => (v ? "true" : "false");
  const extra = p.protectedExtra
    .map((s) => normalizeProtectedPath(s))
    .filter((s): s is string => s !== null);
  const max = Math.max(0, Math.round(p.deleteBudget.maxFilesPerRun));
  const keepDays = Math.max(0, Math.round(p.auditKeepDays));
  return [
    SEC_BEGIN,
    "[security]",
    `protect_reads = ${b(p.protectReads)}`,
    `file_scope = ${tomlString(p.fileScope)}`,
    `auto_edit = ${b(p.autoEdit)}`,
    `trash_first = ${b(p.trashFirst)}`,
    `network_tools = ${b(p.networkTools)}`,
    `mcp_grant = ${b(p.mcpGrant)}`,
    `trust_mcp_readonly = ${b(p.trustMcpReadonly)}`,
    `ext_source = ${tomlString(p.extSource)}`,
    `audit_keep_days = ${keepDays}`,
    "",
    "[security.gates]",
    `hard_deny = ${b(p.gates.hardDeny)}`,
    `self_protect = ${b(p.gates.selfProtect)}`,
    `protected_paths = ${b(p.gates.protectedPaths)}`,
    `supply_chain = ${b(p.gates.supplyChain)}`,
    `system_ops = ${b(p.gates.systemOps)}`,
    `egress = ${b(p.gates.egress)}`,
    `delete_budget = ${b(p.gates.deleteBudget)}`,
    "",
    "[security.protected]",
    `extra = [${extra.map(tomlString).join(", ")}]`,
    "",
    "[security.delete_budget]",
    `max_files_per_run = ${max}`,
    `enforcement = ${tomlString(p.deleteBudget.enforcement)}`,
    "",
    "[security.supply_chain]",
    `net_script = ${b(p.supplyChain.netScript)}`,
    `pkg_script = ${b(p.supplyChain.pkgScript)}`,
    `git_hook = ${b(p.supplyChain.gitHook)}`,
    `cron_task = ${b(p.supplyChain.cronTask)}`,
    `auto_start = ${b(p.supplyChain.autoStart)}`,
    "",
    "[security.system_ops]",
    `privilege = ${b(p.systemOps.privilege)}`,
    `sys_pkg = ${b(p.systemOps.sysPkg)}`,
    `env_var = ${b(p.systemOps.envVar)}`,
    "",
    "[security.egress]",
    `outbound_confirm = ${b(p.egress.outboundConfirm)}`,
    SEC_END,
  ];
}
