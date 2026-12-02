//! 规则层：`tool:<glob>` / `shell:<glob>` 的解析、归一化与匹配。
//!
//! 全 workspace **唯一**的规则语法实现；`laji-policy` 的权限链与 `laji-security`
//! 的路径/命令闸门共用这里的语义，避免两侧漂移。

/// 极简 glob：仅支持 `*`（匹配任意长度任意字符）。足够表达 `cargo *` / `git status`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Glob {
    parts: Vec<String>,
}

impl Glob {
    pub fn new(pattern: &str) -> Self {
        Self {
            parts: pattern.split('*').map(str::to_string).collect(),
        }
    }

    pub fn matches(&self, text: &str) -> bool {
        if self.parts.len() == 1 {
            return self.parts[0] == text;
        }
        let mut rest = text;
        for (i, part) in self.parts.iter().enumerate() {
            if part.is_empty() {
                continue;
            }
            let first = i == 0;
            let last = i == self.parts.len() - 1;
            if first {
                let Some(r) = rest.strip_prefix(part.as_str()) else {
                    return false;
                };
                rest = r;
            } else if last {
                return rest.ends_with(part.as_str());
            } else {
                let Some(pos) = rest.find(part.as_str()) else {
                    return false;
                };
                rest = &rest[pos + part.len()..];
            }
        }
        true
    }
}

/// 规则作用面。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuleKind {
    /// `tool:<name glob>`，匹配工具名。
    Tool,
    /// `shell:<command glob>`，匹配 shell 命令原文。
    Shell,
}

/// 单条规则。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    pub kind: RuleKind,
    pub pattern: String,
    glob: Glob,
}

impl Rule {
    /// 解析 `tool:` / `shell:` 前缀。前缀缺失视为配置错误（不静默忽略，避免误放行）。
    pub fn parse(raw: &str) -> Result<Self, String> {
        let s = raw.trim();
        let (kind, pattern) = if let Some(p) = s.strip_prefix("tool:") {
            (RuleKind::Tool, p.trim())
        } else if let Some(p) = s.strip_prefix("shell:") {
            (RuleKind::Shell, p.trim())
        } else {
            return Err(format!("rule must start with tool: or shell:, got {raw:?}"));
        };
        if pattern.is_empty() {
            return Err(format!("rule {raw:?} has an empty pattern"));
        }
        Ok(Self {
            kind,
            pattern: pattern.to_string(),
            glob: Glob::new(pattern),
        })
    }

    pub fn matches_tool(&self, tool_name: &str) -> bool {
        self.kind == RuleKind::Tool && self.glob.matches(tool_name)
    }

    pub fn matches_command(&self, command: &str) -> bool {
        self.kind == RuleKind::Shell && self.glob.matches(command.trim())
    }

    /// 与「工具调用」整体匹配：shell 规则只在有命令原文时生效。
    pub fn matches_call(&self, tool_name: &str, command: Option<&str>) -> bool {
        match self.kind {
            RuleKind::Tool => self.matches_tool(tool_name),
            RuleKind::Shell => command.is_some_and(|c| self.matches_command(c)),
        }
    }
}

/// 归一化用户在设置页输入的一行文本：缺前缀时按 `shell:` 补全。
///
/// 客户端 `shared/security-config.ts::normalizeRuleInput` 必须与本函数保持一致。
///
/// 前缀大小写不敏感（界面上手打 `Shell:` 是常事），归一化后统一成小写；
/// 命令本体的大小写**原样保留**——shell 命令是大小写敏感的。
pub fn normalize_input(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let lower = s.to_ascii_lowercase();
    for ns in ["tool:", "shell:"] {
        if lower.starts_with(ns) {
            let rule = format!("{ns}{}", s[ns.len()..].trim());
            Rule::parse(&rule).ok()?;
            return Some(rule);
        }
    }
    let rule = format!("shell:{s}");
    Rule::parse(&rule).ok()?;
    Some(rule)
}

/// 有序规则集；`find` 返回首个命中。
#[derive(Debug, Clone, Default)]
pub struct RuleSet {
    rules: Vec<Rule>,
}

impl RuleSet {
    /// 从配置解析；任一条非法即整体失败（让 daemon 启动失败而不是静默忽略）。
    pub fn parse_all(raw: &[String]) -> Result<Self, String> {
        let mut rules = Vec::with_capacity(raw.len());
        for item in raw {
            rules.push(Rule::parse(item)?);
        }
        Ok(Self { rules })
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    pub fn len(&self) -> usize {
        self.rules.len()
    }

    pub fn contains(&self, raw: &str) -> bool {
        Rule::parse(raw)
            .map(|r| {
                self.rules
                    .iter()
                    .any(|x| x.pattern == r.pattern && x.kind == r.kind)
            })
            .unwrap_or(false)
    }

    pub fn find_call(&self, tool_name: &str, command: Option<&str>) -> Option<&Rule> {
        self.rules
            .iter()
            .find(|r| r.matches_call(tool_name, command))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glob_semantics() {
        assert!(Glob::new("cargo *").matches("cargo test --workspace"));
        assert!(!Glob::new("cargo *").matches("cargo"));
        assert!(Glob::new("cargo*").matches("cargo"));
        assert!(Glob::new("git status").matches("git status"));
        assert!(!Glob::new("git status").matches("git status --short"));
        assert!(Glob::new("*").matches("anything"));
        assert!(Glob::new("*.rs").matches("main.rs"));
        assert!(Glob::new("a*b*c").matches("aXXbYYc"));
    }

    #[test]
    fn rule_requires_prefix() {
        assert!(Rule::parse("cargo *").is_err());
        assert!(Rule::parse("shell:").is_err());
        assert!(Rule::parse("shell:cargo *").is_ok());
        assert!(Rule::parse("tool:builtin:read_file").is_ok());
    }

    #[test]
    fn tool_rule_ignores_command() {
        let r = Rule::parse("tool:builtin:read_file").unwrap();
        assert!(r.matches_call("builtin:read_file", None));
        assert!(!r.matches_call("builtin:write_file", None));
    }

    #[test]
    fn shell_rule_needs_command() {
        let r = Rule::parse("shell:cargo *").unwrap();
        assert!(r.matches_call("builtin:run_terminal", Some("cargo test")));
        assert!(!r.matches_call("builtin:write_file", None));
    }

    #[test]
    fn normalize_adds_shell_prefix() {
        assert_eq!(normalize_input("npm *").unwrap(), "shell:npm *");
        assert_eq!(
            normalize_input("  tool:builtin:grep ").unwrap(),
            "tool:builtin:grep"
        );
        assert!(normalize_input("   ").is_none());
    }

    #[test]
    fn normalize_lowercases_namespace_but_keeps_command_case() {
        assert_eq!(normalize_input("Shell: npm *").unwrap(), "shell:npm *");
        assert_eq!(
            normalize_input("TOOL:builtin:grep").unwrap(),
            "tool:builtin:grep"
        );
        // 命令本体保持原样：`Rm -Rf` 与 `rm -rf` 是两条不同的规则文本。
        assert_eq!(normalize_input("Rm -Rf ./x").unwrap(), "shell:Rm -Rf ./x");
        assert!(normalize_input("shell:").is_none());
    }
}
