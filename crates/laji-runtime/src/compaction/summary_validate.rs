//! 摘要后校验与 recovery 块：路径须在 transcript 中出现；附 last error / active paths。

use std::collections::HashSet;

/// 校验 LLM 摘要并在通过时附加 recovery 块；失败返回原因字符串。
pub fn validate_and_enhance_summary(
    summary: &str,
    transcript: &str,
    original_task: &str,
) -> Result<String, String> {
    let transcript_paths = extract_paths(transcript);
    if !transcript_paths.is_empty() {
        let summary_paths = extract_paths(summary);
        let overlap = transcript_paths
            .iter()
            .filter(|p| summary_paths.contains(*p))
            .count();
        if overlap == 0 {
            return Err(format!(
                "summary missing transcript paths: transcript had {} distinct paths, summary matched 0",
                transcript_paths.len()
            ));
        }
    }
    if summary.trim().len() < 40 {
        return Err("summary too short".into());
    }
    let recovery = build_recovery_block(transcript, original_task);
    if recovery.is_empty() {
        Ok(summary.trim().to_string())
    } else {
        Ok(format!("{}\n\n{}", summary.trim(), recovery))
    }
}

fn build_recovery_block(transcript: &str, original_task: &str) -> String {
    let mut block = String::new();
    if let Some(err) = last_error_line(transcript) {
        block.push_str("## Recovery hints\n");
        block.push_str(&format!("- Last error signal: {err}\n"));
    }
    let paths: Vec<String> = extract_paths(transcript).into_iter().take(8).collect();
    if !paths.is_empty() {
        if block.is_empty() {
            block.push_str("## Recovery hints\n");
        }
        block.push_str("- Active paths in compacted history: ");
        block.push_str(&paths.join(", "));
        block.push('\n');
    }
    let task_line = original_task.lines().next().unwrap_or("").trim();
    if !task_line.is_empty() {
        if block.is_empty() {
            block.push_str("## Recovery hints\n");
        }
        block.push_str(&format!("- Original task (first line): {task_line}\n"));
    }
    block.trim_end().to_string()
}

fn last_error_line(transcript: &str) -> Option<String> {
    transcript
        .lines()
        .rev()
        .find(|l| {
            let lower = l.to_ascii_lowercase();
            lower.contains("error")
                || lower.contains("failed")
                || lower.contains("panic")
                || lower.contains("exception")
        })
        .map(|l| {
            let t = l.trim();
            if t.chars().count() > 200 {
                t.chars().take(200).collect::<String>() + "…"
            } else {
                t.to_string()
            }
        })
}

fn extract_paths(text: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    extract_json_path_fields(text, &mut out);
    for token in
        text.split(|c: char| c.is_whitespace() || c == '(' || c == ')' || c == ',' || c == '`')
    {
        let t = token.trim_matches('"').trim_matches('\'');
        if path_like(t) {
            out.insert(normalize_path_token(t));
        }
    }
    out
}

/// 从 tool 参数 JSON 片段提取 `"path":"…"`（read_file 等）。
fn extract_json_path_fields(text: &str, out: &mut HashSet<String>) {
    let mut rest = text;
    while let Some(i) = rest.find("\"path\"") {
        rest = &rest[i + 6..];
        let Some(colon) = rest.find(':') else { break };
        rest = rest[colon + 1..].trim_start();
        if !rest.starts_with('"') {
            continue;
        }
        rest = &rest[1..];
        let Some(end) = rest.find('"') else { break };
        let p = normalize_path_token(&rest[..end]);
        if path_like(&p) {
            out.insert(p);
        }
        rest = &rest[end..];
    }
}

fn path_like(s: &str) -> bool {
    if s.len() < 4 || s.len() > 260 {
        return false;
    }
    (s.contains('/') || s.contains('\\') || s.contains('.'))
        && !s.starts_with("http://")
        && !s.starts_with("https://")
        && s.chars().any(|c| c.is_alphabetic())
}

fn normalize_path_token(s: &str) -> String {
    s.replace('\\', "/").trim_start_matches("./").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_summary_with_paths() {
        let transcript = "read src/lib.rs\nError: failed at src/lib.rs:10";
        let summary = "## Key findings\n- src/lib.rs has bug\n## Completed\n- read file";
        assert!(validate_and_enhance_summary(summary, transcript, "fix lib").is_ok());
    }

    #[test]
    fn rejects_summary_without_paths_when_transcript_has_many() {
        let transcript = "src/a.rs src/b.rs src/c.rs src/d.rs all read";
        let summary = "## Completed\n- did some work\n## Open items\n- continue";
        assert!(validate_and_enhance_summary(summary, transcript, "task").is_err());
    }
}
