import { describe, expect, it } from "vitest";

import {
  DEFAULT_SECURITY_SECTION,
  normalizeAllowDomain,
  normalizeProtectedPath,
  normalizeRuleInput,
  readPermissionRules,
  syncPermissionsKeys,
  syncSecurityConfig,
  syncSecuritySection,
  type SecuritySectionPolicy,
} from "../src/shared/security-config";

describe("normalizeAllowDomain", () => {
  it("accepts bare domains, scheme prefixes, case and trailing dots", () => {
    expect(normalizeAllowDomain("github.com")).toBe("github.com");
    expect(normalizeAllowDomain("  GitHub.COM. ")).toBe("github.com");
    expect(normalizeAllowDomain("https://example.com")).toBe("example.com");
    expect(normalizeAllowDomain("*.wikipedia.org")).toBe("*.wikipedia.org");
  });

  it("rejects paths, ports, whitespace and misplaced wildcards", () => {
    for (const bad of ["", "ex.com/x", "ex.com:8443", "a b.com", "*x.example.com", "*.example.*", "https://ex.com/p?q"]) {
      expect(normalizeAllowDomain(bad)).toBeNull();
    }
  });
});

describe("syncPermissionsKeys", () => {
  it("creates a permissions section when missing", () => {
    const { text, changed } = syncPermissionsKeys("[runtime]\nmax = 1\n", {
      networkConfirm: true,
      networkAllowDomains: ["github.com"],
    });
    expect(changed).toBe(true);
    expect(text).toContain("[permissions]");
    expect(text).toContain("network_confirm = true");
    expect(text).toContain('network_allow_domains = ["github.com"]');
    expect(text).toContain("[runtime]");
  });

  it("upserts keys inside an existing section, preserving user keys", () => {
    const current = [
      "[permissions]",
      'mode = "auto"',
      'allow = ["tool:builtin:grep"]',
      "network_confirm = false",
      "",
      "[runtime]",
      "max = 1",
    ].join("\n");
    const { text, changed } = syncPermissionsKeys(current, {
      networkConfirm: true,
      networkAllowDomains: ["a.com", "*.b.org"],
    });
    expect(changed).toBe(true);
    expect(text).toContain('mode = "auto"');
    expect(text).toContain('allow = ["tool:builtin:grep"]');
    expect(text).toContain("[runtime]");
    expect(text).not.toContain("network_confirm = false");
    expect(text).toContain("network_confirm = true");
    expect(text).toContain('network_allow_domains = ["a.com", "*.b.org"]');
    // exactly one [permissions] header
    expect(text.match(/^\[permissions\]$/gm)).toHaveLength(1);
  });

  it("is idempotent (second write reports no change)", () => {
    const first = syncPermissionsKeys(null, { networkConfirm: false, networkAllowDomains: [] });
    const second = syncPermissionsKeys(first.text, { networkConfirm: false, networkAllowDomains: [] });
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
  });

  it("keeps CRLF files stable and strips stale markers", () => {
    const stale = "# x\r\n# >>> laji-security (managed by Laji Desktop)\r\n# <<< laji-security\r\n";
    const { text } = syncPermissionsKeys(stale, { networkConfirm: true, networkAllowDomains: [] });
    expect(text).not.toContain("# >>> laji-security (managed by Laji Desktop)\r\n# <<< laji-security");
    expect(text).toContain("network_confirm = true");
  });
});

describe("normalizeProtectedPath", () => {
  it("accepts real paths, tildes and filename globs", () => {
    expect(normalizeProtectedPath("  /srv/important ")).toBe("/srv/important");
    expect(normalizeProtectedPath("~/.vault")).toBe("~/.vault");
    expect(normalizeProtectedPath("*.tfstate")).toBe("*.tfstate");
    expect(normalizeProtectedPath("D:\\secrets")).toBe("D:\\secrets");
  });

  it("rejects match-everything and multi-line entries", () => {
    for (const bad of ["", "   ", "*", "**", "/", "\\", "~", ".", "..", "a\nb", "a\rb"]) {
      expect(normalizeProtectedPath(bad)).toBeNull();
    }
  });
});

describe("syncSecuritySection", () => {
  const withExtra = (extra: string[]): SecuritySectionPolicy => ({
    ...DEFAULT_SECURITY_SECTION,
    protectedExtra: extra,
  });

  it("writes a complete section when the file is empty", () => {
    const { text, changed } = syncSecuritySection(null, DEFAULT_SECURITY_SECTION);
    expect(changed).toBe(true);
    expect(text).toContain("[security]");
    expect(text).toContain("[security.gates]");
    expect(text).toContain("[security.protected]");
    expect(text).toContain("[security.delete_budget]");
    expect(text).toContain("[security.supply_chain]");
    expect(text).toContain("[security.system_ops]");
    expect(text).toContain("[security.egress]");
    expect(text).toContain("max_files_per_run = 20");
    expect(text).toContain('enforcement = "confirm"');
    // 空数组也要显式写出，否则用户手改 `extra` 后会留下旧值。
    expect(text).toContain("extra = []");
    expect(text.startsWith("# >>> laji-security:section")).toBe(true);
    expect(text.endsWith("\n")).toBe(true);
  });

  it("replaces the whole region and leaves other sections alone", () => {
    const current = [
      "[permissions]",
      'mode = "auto"',
      "",
      "[security]",
      "protect_reads = true",
      "",
      "[security.gates]",
      "egress = false",
      "",
      "[security.system_ops]",
      "privilege = false",
      "",
      "[runtime]",
      "max = 1",
    ].join("\n");
    const { text, changed } = syncSecuritySection(current, DEFAULT_SECURITY_SECTION);
    expect(changed).toBe(true);
    // 旧值必须被整段带走：残留的 [security.gates] 会和新值合并成意外策略。
    expect(text).not.toContain("protect_reads = true");
    expect(text).not.toContain("egress = false");
    expect(text).not.toContain("privilege = false");
    expect(text.match(/^\[security\]$/gm)).toHaveLength(1);
    expect(text.match(/^\[security\.gates\]$/gm)).toHaveLength(1);
    expect(text).toContain("protect_reads = false");
    expect(text).toContain("[permissions]");
    expect(text).toContain('mode = "auto"');
    expect(text).toContain("[runtime]");
  });

  it("round-trips protected extra entries and quotes them", () => {
    const { text } = syncSecuritySection(null, withExtra(["/srv/a", "*.tfstate"]));
    expect(text).toContain('extra = ["/srv/a", "*.tfstate"]');
    // 非法条目在渲染时被丢弃，不会写出让 daemon 拒绝整份配置的键。
    const dirty = syncSecuritySection(null, withExtra(["/srv/a", "*", "", "  "])).text;
    expect(dirty).toContain('extra = ["/srv/a"]');
  });

  it("is idempotent (second write reports no change)", () => {
    const first = syncSecuritySection(null, DEFAULT_SECURITY_SECTION);
    const second = syncSecuritySection(first.text, DEFAULT_SECURITY_SECTION);
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
  });

  it("normalizes CRLF input instead of doubling newlines", () => {
    const crlf = "[security]\r\nprotect_reads = true\r\n";
    const { text } = syncSecuritySection(crlf, DEFAULT_SECURITY_SECTION);
    expect(text).not.toContain("\r");
    expect(text).not.toContain("\n\n\n");
  });
});

describe("syncSecurityConfig", () => {
  it("writes both managed regions in one pass", () => {
    const { text } = syncSecurityConfig("[runtime]\nmax = 1\n", {
      networkConfirm: true,
      networkAllowDomains: ["github.com"],
      ...DEFAULT_SECURITY_SECTION,
      shellIsolation: "platform",
      auditLog: true,
    });
    expect(text).toContain("[permissions]");
    expect(text).toContain('network_allow_domains = ["github.com"]');
    expect(text).toContain("[security]");
    expect(text).toContain("[security.supply_chain]");
    // `platform` = 不写 sandbox 键，用户原有的 `[runtime]` 内容原样保留。
    expect(text).toContain("[runtime]");
    expect(text).toContain("max = 1");
    expect(text).not.toContain("sandbox =");
    expect(text).toContain("[daemon]");
    expect(text).toContain("audit_log = true");
  });

  it("writes an explicit sandbox backend when the user picks one", () => {
    const { text, changed } = syncSecurityConfig(null, {
      networkConfirm: true,
      networkAllowDomains: [],
      ...DEFAULT_SECURITY_SECTION,
      shellIsolation: "windows_job",
      auditLog: false,
    });
    expect(changed).toBe(true);
    expect(text).toContain("[runtime.subagent]");
    expect(text).toContain('sandbox = "windows_job"');
    expect(text).toContain("audit_log = false");
  });

  it("strips the managed sandbox key but keeps the rest of [runtime.subagent]", () => {
    // 整段重写会连段内其他键（`worktree_dir` 等）一起抹掉，所以只删托管键、不动同段邻居。
    const current = '[runtime.subagent]\nworktree_dir = ".laji/worktrees"\nsandbox = "none"\n';
    const { text } = syncSecurityConfig(current, {
      networkConfirm: true,
      networkAllowDomains: [],
      ...DEFAULT_SECURITY_SECTION,
      shellIsolation: "platform",
      auditLog: true,
    });
    expect(text).toContain("[runtime.subagent]");
    expect(text).toContain('worktree_dir = ".laji/worktrees"');
    expect(text).not.toContain("sandbox =");
  });

  it("does not invent a [runtime] section when the user never had one", () => {
    const { text } = syncSecurityConfig(null, {
      networkConfirm: true,
      networkAllowDomains: [],
      ...DEFAULT_SECURITY_SECTION,
      shellIsolation: "platform",
      auditLog: true,
    });
    expect(text).not.toContain("[runtime");
  });

  it("is idempotent across both regions", () => {
    const policy = {
      networkConfirm: false,
      networkAllowDomains: ["a.com"],
      ...DEFAULT_SECURITY_SECTION,
      shellIsolation: "docker_exec" as const,
      auditLog: false,
      supplyChain: { ...DEFAULT_SECURITY_SECTION.supplyChain, cronTask: false },
    };
    const first = syncSecurityConfig(null, policy);
    const second = syncSecurityConfig(first.text, policy);
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
  });

  /**
   * Golden：这段文本是 daemon 侧的输入契约，逐字抄在
   * `crates/laji-security/tests/desktop_config.rs::DESKTOP_CONFIG` 里并被解析断言。
   * 改这里的格式 = 同时改那份 Rust 常量，否则 daemon 会开始拒绝加载配置。
   */
  it("emits the exact text the daemon-side contract test parses", () => {
    const { text } = syncSecurityConfig(null, {
      networkConfirm: true,
      networkAllowDomains: ["github.com"],
      allowRules: ["shell:cargo *", "shell:git status"],
      denyRules: ["shell:npm publish *"],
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
      protectedExtra: ["/srv/secret", "*.tfstate"],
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
      shellIsolation: "linux_bwrap",
      auditLog: true,
    });
    expect(text).toBe(`[permissions]
# >>> laji-security (managed by Laji Desktop)
network_confirm = true
network_allow_domains = ["github.com"]
allow = ["shell:cargo *", "shell:git status"]
deny = ["shell:npm publish *"]
# <<< laji-security

[runtime.subagent]
sandbox = "linux_bwrap"

[daemon]
audit_log = true
state_keep_days = 30

# >>> laji-security:section (managed by Laji Desktop)
[security]
protect_reads = false
file_scope = "workspace"
auto_edit = false
trash_first = true
network_tools = true
mcp_grant = true
trust_mcp_readonly = false
ext_source = "local"
audit_keep_days = 30

[security.gates]
hard_deny = true
self_protect = true
protected_paths = true
supply_chain = true
system_ops = true
egress = true
delete_budget = true

[security.protected]
extra = ["/srv/secret", "*.tfstate"]

[security.delete_budget]
max_files_per_run = 20
enforcement = "confirm"

[security.supply_chain]
net_script = true
pkg_script = true
git_hook = true
cron_task = true
auto_start = true

[security.system_ops]
privilege = true
sys_pkg = true
env_var = true

[security.egress]
outbound_confirm = true
# <<< laji-security:section
`);
  });
});

describe("normalizeRuleInput", () => {
  it("adds the shell namespace and lowercases only the namespace", () => {
    expect(normalizeRuleInput("cargo test *")).toBe("shell:cargo test *");
    expect(normalizeRuleInput("  npm run build ")).toBe("shell:npm run build");
    expect(normalizeRuleInput("Shell: npm *")).toBe("shell:npm *");
    expect(normalizeRuleInput("tool:builtin:grep")).toBe("tool:builtin:grep");
    // 命令本体保持原样：shell 命令是大小写敏感的。
    expect(normalizeRuleInput("Rm -Rf ./x")).toBe("shell:Rm -Rf ./x");
  });

  it("rejects empty and multi-line input", () => {
    for (const bad of ["", "   ", "shell:", "a\nb"]) {
      expect(normalizeRuleInput(bad)).toBeNull();
    }
  });
});

describe("permission rule lists", () => {
  const base = { networkConfirm: true, networkAllowDomains: [] };

  it("writes allow / deny once the lists are adopted", () => {
    const { text } = syncPermissionsKeys(null, {
      ...base,
      allowRules: ["shell:cargo *"],
      denyRules: ["shell:npm publish *", "tool:builtin:web_fetch"],
    });
    expect(text).toContain('allow = ["shell:cargo *"]');
    expect(text).toContain('deny = ["shell:npm publish *", "tool:builtin:web_fetch"]');
  });

  it("adopted-but-empty writes empty arrays so the UI state matches the file", () => {
    const { text } = syncPermissionsKeys(null, { ...base, allowRules: [], denyRules: [] });
    expect(text).toContain("allow = []");
    expect(text).toContain("deny = []");
  });

  /** 迁移安全线：没接管之前绝不能删用户手写的规则。 */
  it("leaves hand-written rules alone until they are adopted", () => {
    const current = '[permissions]\nmode = "auto"\nallow = ["shell:make *"]\ndeny = ["shell:rm -rf ./x"]\n';
    const { text } = syncPermissionsKeys(current, base);
    expect(text).toContain('allow = ["shell:make *"]');
    expect(text).toContain('deny = ["shell:rm -rf ./x"]');
    expect(text).toContain('mode = "auto"');
  });

  /** 接管之后同一个键只能出现一次——重复的键会让 daemon 直接启动失败。 */
  it("replaces the existing key instead of appending a duplicate", () => {
    const current = '[permissions]\nmode = "auto"\nallow = ["shell:make *"]\n';
    const { text } = syncPermissionsKeys(current, { ...base, allowRules: ["shell:cargo *"], denyRules: [] });
    expect(text.match(/^allow\s*=/gm)).toHaveLength(1);
    expect(text).toContain('allow = ["shell:cargo *"]');
    expect(text).toContain('mode = "auto"');
  });

  it("is idempotent with rule lists", () => {
    const policy = { ...base, allowRules: ["shell:cargo *"], denyRules: ["shell:npm publish *"] };
    const first = syncPermissionsKeys(null, policy);
    const second = syncPermissionsKeys(first.text, policy);
    expect(second.changed).toBe(false);
  });
});

describe("readPermissionRules", () => {
  it("reads both keys back so the settings page can take them over", () => {
    const current = '[permissions]\nmode = "auto"\nallow = ["shell:make *"]\ndeny = ["shell:rm -rf ./x"]\n\n[runtime]\nmax = 1\n';
    expect(readPermissionRules(current)).toEqual({
      allow: ["shell:make *"],
      deny: ["shell:rm -rf ./x"],
    });
  });

  it("tolerates single quotes and trailing comments", () => {
    const current = "[permissions]\nallow = ['shell:make *'] # my rules\ndeny = []\n";
    expect(readPermissionRules(current)).toEqual({ allow: ["shell:make *"], deny: [] });
  });

  it("returns null when there is nothing to take over", () => {
    expect(readPermissionRules(null)).toBeNull();
    expect(readPermissionRules('mode = "auto"\n')).toBeNull();
    expect(readPermissionRules('[permissions]\nmode = "auto"\n')).toBeNull();
  });

  /** 读回来再写回去必须得到同一份文本（否则每次启动都在重写配置）。 */
  it("round-trips through the writer unchanged", () => {
    const policy = { networkConfirm: true, networkAllowDomains: [], allowRules: ["shell:make *"], denyRules: [] };
    const written = syncPermissionsKeys(null, policy).text;
    const back = readPermissionRules(written)!;
    expect(syncPermissionsKeys(written, { ...policy, ...back }).changed).toBe(false);
  });
});
