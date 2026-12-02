//! Git 感知增量：HEAD + blob hash，配合 Merkle 根判断索引是否需全量重建 ANN。

use std::path::Path;
use std::process::Command;

/// `git ls-files` + 未跟踪文件；非 git 仓库返回 `None`（回退 ignore 遍历）。
pub fn list_indexable_paths(ws: &Path) -> Option<Vec<String>> {
    let root = ws.to_string_lossy();
    let mut paths = Vec::new();
    let arg_sets: [&[&str]; 2] = [
        &["-C", &root, "ls-files", "-z"],
        &[
            "-C",
            &root,
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
        ],
    ];
    for args in arg_sets {
        let output = Command::new("git").args(args).output().ok()?;
        if !output.status.success() {
            return None;
        }
        for part in output.stdout.split(|b| *b == 0) {
            if part.is_empty() {
                continue;
            }
            let p = String::from_utf8_lossy(part).replace('\\', "/");
            if !p.is_empty() {
                paths.push(p);
            }
        }
    }
    paths.sort();
    paths.dedup();
    Some(paths)
}

/// 工作区相对 `HEAD` 的变更路径（已跟踪修改 + 未跟踪新文件）；非 git 仓库返回 `None`。
pub fn changed_paths(ws: &Path) -> Option<Vec<String>> {
    let root = ws.to_string_lossy();
    let mut out = Vec::new();
    for args in [
        ["-C", &root, "diff", "--name-only", "HEAD"],
        ["-C", &root, "ls-files", "--others", "--exclude-standard"],
    ] {
        let output = Command::new("git").args(args).output().ok()?;
        if !output.status.success() {
            return None;
        }
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            let p = line.trim().replace('\\', "/");
            if !p.is_empty() {
                out.push(p);
            }
        }
    }
    out.sort();
    out.dedup();
    Some(out)
}

/// 当前 `HEAD` commit（非 git 仓库返回 `None`）。
pub fn head_commit(ws: &Path) -> Option<String> {
    let out = Command::new("git")
        .args(["-C", ws.to_string_lossy().as_ref(), "rev-parse", "HEAD"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

/// 工作区文件 blob hash（`git hash-object`）；失败返回 `None`。
pub fn blob_hash(ws: &Path, rel_path: &str) -> Option<String> {
    let out = Command::new("git")
        .args(["-C", ws.to_string_lossy().as_ref(), "hash-object", rel_path])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

/// 排序后的 `path:content_hash` 行拼接后 blake3；用于 ANN / 索引版本化。
pub fn merkle_root(paths_and_hashes: &[(String, String)]) -> String {
    let mut rows = paths_and_hashes.to_vec();
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    let mut acc = String::new();
    for (p, h) in rows {
        acc.push_str(&p);
        acc.push(':');
        acc.push_str(&h);
        acc.push('\n');
    }
    blake3::hash(acc.as_bytes()).to_hex().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merkle_is_order_independent() {
        let a = merkle_root(&[("b.rs".into(), "h2".into()), ("a.rs".into(), "h1".into())]);
        let b = merkle_root(&[("a.rs".into(), "h1".into()), ("b.rs".into(), "h2".into())]);
        assert_eq!(a, b);
    }
}
