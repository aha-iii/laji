//! 工作区 linter / IDE 诊断注入（L2）。

use std::path::Path;

/// 客户端上报的单条诊断。
#[derive(Debug, Clone)]
pub struct Diagnostic {
    pub path: String,
    pub line: u32,
    pub column: u32,
    pub severity: String,
    pub message: String,
    pub source: String,
}

/// 渲染 diagnostics 段；按 error → warning → info 排序，超出预算截断。
pub fn render(_workspace: &Path, items: &[Diagnostic], cap: usize) -> String {
    if items.is_empty() || cap == 0 {
        return String::new();
    }
    let mut sorted: Vec<&Diagnostic> = items.iter().collect();
    sorted.sort_by(|a, b| {
        severity_rank(&a.severity)
            .cmp(&severity_rank(&b.severity))
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.line.cmp(&b.line))
    });

    let mut out = String::from("# Workspace diagnostics\n\n");
    let mut used = out.len();
    let mut omitted = 0usize;
    for d in sorted {
        let rel = d
            .path
            .trim()
            .trim_start_matches("./")
            .trim_start_matches('\\');
        let src = if d.source.is_empty() {
            String::new()
        } else {
            format!(" ({})", d.source)
        };
        let line = format!(
            "- [{sev}] `{path}`:{line}:{col}{src}: {msg}\n",
            sev = d.severity,
            path = rel,
            line = d.line.max(1),
            col = d.column.max(1),
            msg = d.message.trim(),
        );
        if used + line.len() > cap {
            omitted += 1;
            continue;
        }
        used += line.len();
        out.push_str(&line);
    }
    if omitted > 0 {
        out.push_str(&format!(
            "\n… ({omitted} more diagnostics omitted: context budget)\n"
        ));
    }
    out.trim_end().to_string()
}

fn severity_rank(sev: &str) -> u8 {
    match sev.to_ascii_lowercase().as_str() {
        "error" => 0,
        "warning" => 1,
        "info" => 2,
        _ => 3,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_and_truncates() {
        let tmp = tempfile::tempdir().unwrap();
        let items = vec![
            Diagnostic {
                path: "src/a.rs".into(),
                line: 1,
                column: 2,
                severity: "warning".into(),
                message: "unused".into(),
                source: "clippy".into(),
            },
            Diagnostic {
                path: "src/b.rs".into(),
                line: 10,
                column: 1,
                severity: "error".into(),
                message: "type mismatch".into(),
                source: String::new(),
            },
        ];
        let text = render(tmp.path(), &items, 500);
        assert!(text.contains("error"));
        assert!(text.contains("warning"));
        assert!(text.find("error").unwrap() < text.find("warning").unwrap());
    }
}
