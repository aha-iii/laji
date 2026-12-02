//! IDE 集成终端快照（L2）。

/// 客户端上报的终端状态。
#[derive(Debug, Clone, Default)]
pub struct TerminalState {
    pub name: String,
    pub cwd: String,
    pub last_command: String,
    pub last_exit_code: i32,
}

/// 渲染终端快照；超出预算截断条目数。
pub fn render(terminals: &[TerminalState], cap: usize) -> String {
    if terminals.is_empty() || cap == 0 {
        return String::new();
    }
    let mut out = String::from("# IDE terminals\n\n");
    let mut used = out.len();
    let mut shown = 0usize;
    for t in terminals {
        let cwd = if t.cwd.is_empty() {
            "(cwd unknown)".to_string()
        } else {
            t.cwd.clone()
        };
        let cmd = if t.last_command.is_empty() {
            String::new()
        } else {
            format!(", last: `{}`", t.last_command.trim())
        };
        let exit = if t.last_exit_code >= 0 {
            format!(", exit: {}", t.last_exit_code)
        } else {
            String::new()
        };
        let line = format!("- **{}** cwd: `{cwd}`{cmd}{exit}\n", t.name);
        if used + line.len() > cap {
            break;
        }
        used += line.len();
        shown += 1;
        out.push_str(&line);
    }
    let omitted = terminals.len().saturating_sub(shown);
    if omitted > 0 {
        out.push_str(&format!(
            "\n… ({omitted} more terminals omitted: context budget)\n"
        ));
    }
    out.trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_terminal_line() {
        let text = render(
            &[TerminalState {
                name: "bash".into(),
                cwd: "/proj".into(),
                last_command: "cargo test".into(),
                last_exit_code: 0,
            }],
            500,
        );
        assert!(text.contains("cargo test"));
        assert!(text.contains("exit: 0"));
    }
}
