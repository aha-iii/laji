//! 已观测旁路：把源码/检索结果 dump 到 `.scratch-*` / `.tmp-*` 再分页读。

/// 命令是否同时「读源」并写入调查暂存文件名。
pub fn is_scratch_dump(command: &str) -> bool {
    if !has_read_source(command) {
        return false;
    }
    dest_paths(command)
        .into_iter()
        .any(|p| is_scratch_basename(&basename(&p)))
}

fn has_read_source(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    lower.contains("readalltext")
        || lower.contains("readalllines")
        || lower.contains("get-content")
        || lower.contains("getfiles")
}

fn is_scratch_basename(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.starts_with(".scratch-") || n.starts_with(".scratch_") || n.starts_with(".tmp-")
}

fn basename(path: &str) -> String {
    path.replace('\\', "/")
        .rsplit('/')
        .next()
        .unwrap_or(path)
        .to_string()
}

/// 供 Evidence Side 通道守卫复用（写目标路径提取）。
pub fn dest_paths_for_guard(cmd: &str) -> Vec<String> {
    dest_paths(cmd)
}

fn dest_paths(cmd: &str) -> Vec<String> {
    let mut out = Vec::new();
    for (marker, after) in [
        ("writealltext", 12usize),
        ("set-content", 11),
        ("out-file", 8),
    ] {
        let lower = cmd.to_ascii_lowercase();
        let mut rest = lower.as_str();
        let orig = cmd;
        while let Some(idx) = rest.find(marker) {
            let abs = orig.len() - rest.len() + idx + after;
            if let Some(p) = first_path_after(&orig[abs.min(orig.len())..]) {
                out.push(p);
            }
            rest = &rest[idx + marker.len()..];
        }
    }
    if let Some(gt) = cmd.rfind('>') {
        if !cmd[gt..].starts_with(">>") {
            if let Some(p) = first_path_after(&cmd[gt + 1..]) {
                out.push(p);
            }
        }
    }
    out
}

fn first_path_after(s: &str) -> Option<String> {
    let s = s.trim_start_matches(|c: char| c == '(' || c == ',' || c.is_whitespace());
    if s.is_empty() {
        return None;
    }
    if s.starts_with('\'') || s.starts_with('"') {
        let q = s.chars().next()?;
        let rest = &s[q.len_utf8()..];
        let end = rest.find(q)?;
        let inner = rest[..end].trim();
        if inner.is_empty() {
            return None;
        }
        return Some(inner.to_string());
    }
    let token = s
        .split(|c: char| c.is_whitespace() || c == ',' || c == ')' || c == ';')
        .next()?
        .trim();
    if token.is_empty() || token.starts_with('-') {
        return None;
    }
    Some(token.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_powershell_dump_is_true() {
        let cmd = r#"[System.IO.File]::ReadAllText('D:\ws\Foo.java'); [IO.File]::WriteAllText('.scratch-rpc2.txt', $t)"#;
        assert!(is_scratch_dump(cmd));
    }

    #[test]
    fn echo_redirect_without_read_source_is_false() {
        assert!(!is_scratch_dump("echo x > .scratch-x.txt"));
    }

    #[test]
    fn tmp_dest_with_get_content_is_true() {
        assert!(is_scratch_dump(
            "Get-Content Foo.java | Set-Content .tmp-dump.txt"
        ));
    }
}
