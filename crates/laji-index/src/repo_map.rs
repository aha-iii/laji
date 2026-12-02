//! Repo map：给模型的仓库骨架（文件 → 顶层符号签名），在字符预算内按重要度截断。
//!
//! 文件排序 = 被引用度 + 任务相关度：
//! - 被引用度：文件内每个符号名被多少个 **其它文件** 提及（词法倒排的近似，
//!   代替完整 PageRank；对 P1 规模足够且无需构建引用图）；
//! - 任务相关度：`hint_keywords`（用户 prompt 的 token）命中路径或符号名的次数，
//!   权重 [`HINT_WEIGHT`]，保证与当前任务直接相关的文件即使冷门也进入前列。

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::db::SymbolRow;
use crate::tokenize::tokenize;

/// 每个 hint 命中相当于多少「被引用」权重。
const HINT_WEIGHT: f64 = 4.0;
/// seed 路径（open_files / explicit_paths）额外加权。
const SEED_PATH_WEIGHT: f64 = 6.0;
/// 单文件最多列出的符号数；其余以 `… (+N)` 提示。
const MAX_SYMBOLS_PER_FILE: usize = 14;
/// 单行签名最长字符数（repo map 内再收紧一次，避免长泛型签名吃掉预算）。
const LINE_MAX_CHARS: usize = 110;

/// 渲染 repo map。`ref_counts`：符号名 token（小写）→ 提及该 token 的文件数。
///
/// `budget_chars` 为 0 时返回空串（L1 关闭）。
pub fn render(
    symbols: &[SymbolRow],
    all_files: &[String],
    ref_counts: &HashMap<String, u32>,
    hint_keywords: &[String],
    seed_paths: &[String],
    budget_chars: usize,
) -> String {
    if budget_chars == 0 || all_files.is_empty() {
        return String::new();
    }
    let hints: HashSet<String> = hint_keywords.iter().flat_map(|k| tokenize(k)).collect();
    let seeds: HashSet<String> = seed_paths.iter().map(|p| normalize_seed_path(p)).collect();

    let mut by_file: BTreeMap<&str, Vec<&SymbolRow>> = BTreeMap::new();
    for s in symbols {
        by_file.entry(s.path.as_str()).or_default().push(s);
    }

    let mut scored: Vec<(f64, &str)> = all_files
        .iter()
        .map(|path| {
            let syms = by_file.get(path.as_str());
            let mut score = 0.0;
            for s in syms.into_iter().flatten() {
                // 只看顶层符号名的末段：`Type::method` 的引用度由 `method` token 体现。
                let last = s.name.rsplit(['.', ':']).next().unwrap_or(&s.name);
                let key = last.to_lowercase();
                let refs = ref_counts.get(&key).copied().unwrap_or(0);
                // 自身文件也会命中一次；减 1 得到「其它文件」数。
                score += ((refs.saturating_sub(1)) as f64 + 1.0).ln();
                if hints.iter().any(|h| key.contains(h.as_str())) {
                    score += HINT_WEIGHT;
                }
            }
            let path_tokens: HashSet<String> = tokenize(path).into_iter().collect();
            score += HINT_WEIGHT * path_tokens.intersection(&hints).count() as f64;
            if seeds
                .iter()
                .any(|s| path == s || path.ends_with(s) || s.ends_with(path))
            {
                score += SEED_PATH_WEIGHT;
            }
            (score, path.as_str())
        })
        .collect();
    scored.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.1.cmp(b.1))
    });

    let header = format!(
        "# Repository map ({} indexed files; most-referenced and task-relevant first; `path:line kind name`)\n",
        all_files.len()
    );
    let mut out = header;
    let mut remaining = budget_chars.saturating_sub(out.len());
    let mut shown = 0usize;
    for (_, path) in &scored {
        let block = render_file(path, by_file.get(path).map(|v| v.as_slice()).unwrap_or(&[]));
        if block.len() > remaining {
            break;
        }
        remaining -= block.len();
        out.push_str(&block);
        shown += 1;
    }
    if shown < scored.len() {
        out.push_str(&format!(
            "… {} more files not shown (use builtin:codebase_search / builtin:find_symbol)\n",
            scored.len() - shown
        ));
    }
    out.trim_end().to_string()
}

/// 单目录骨架：仅包含 `folder_prefix` 下已索引文件（字符预算内）。
pub fn render_folder(
    symbols: &[SymbolRow],
    all_files: &[String],
    folder_prefix: &str,
    budget_chars: usize,
) -> String {
    if budget_chars == 0 {
        return String::new();
    }
    let prefix = normalize_seed_path(folder_prefix);
    let prefix_dir = if prefix.ends_with('/') {
        prefix.clone()
    } else {
        format!("{prefix}/")
    };
    let prefix_file = prefix.trim_end_matches('/');

    let scoped: Vec<&str> = all_files
        .iter()
        .filter(|p| {
            let p = p.as_str();
            p == prefix_file || p.starts_with(prefix_dir.as_str())
        })
        .map(|p| p.as_str())
        .collect();
    if scoped.is_empty() {
        return format!(
            "# Folder map: `{prefix}/`\n(no indexed files under this path; use builtin:list_dir)\n"
        );
    }

    let mut by_file: BTreeMap<&str, Vec<&SymbolRow>> = BTreeMap::new();
    for s in symbols {
        if scoped.contains(&s.path.as_str()) {
            by_file.entry(s.path.as_str()).or_default().push(s);
        }
    }

    let header = format!(
        "# Folder map: `{prefix}/` ({} indexed files; `path:line kind name`)\n",
        scoped.len()
    );
    let mut out = header;
    let mut remaining = budget_chars.saturating_sub(out.len());
    let mut shown = 0usize;
    let total = scoped.len();
    for path in &scoped {
        let block = render_file(
            path,
            by_file.get(*path).map(|v| v.as_slice()).unwrap_or(&[]),
        );
        if block.len() > remaining {
            break;
        }
        remaining -= block.len();
        out.push_str(&block);
        shown += 1;
    }
    if shown < total {
        out.push_str(&format!(
            "… {} more files not shown under `{prefix}/`\n",
            total - shown
        ));
    }
    out.trim_end().to_string()
}

fn render_file(path: &str, syms: &[&SymbolRow]) -> String {
    let mut s = format!("{path}\n");
    for sym in syms.iter().take(MAX_SYMBOLS_PER_FILE) {
        let sig = truncate(&sym.signature, LINE_MAX_CHARS);
        s.push_str(&format!("  {}: {} {}\n", sym.start_line, sym.kind, sig));
    }
    if syms.len() > MAX_SYMBOLS_PER_FILE {
        s.push_str(&format!(
            "  … (+{} symbols)\n",
            syms.len() - MAX_SYMBOLS_PER_FILE
        ));
    }
    s
}

fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut t: String = s.chars().take(max).collect();
    t.push('…');
    t
}

fn normalize_seed_path(path: &str) -> String {
    path.replace('\\', "/").trim_start_matches("./").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sym(path: &str, name: &str, line: u32) -> SymbolRow {
        SymbolRow {
            path: path.into(),
            name: name.into(),
            kind: "fn".into(),
            start_line: line,
            end_line: line + 5,
            signature: format!("pub fn {name}()"),
        }
    }

    #[test]
    fn orders_by_references_and_hints_and_respects_budget() {
        let symbols = vec![
            sym("src/a.rs", "alpha", 1),
            sym("src/b.rs", "beta", 1),
            sym("src/c.rs", "gamma", 1),
        ];
        let files: Vec<String> = ["src/a.rs", "src/b.rs", "src/c.rs"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let mut refs = HashMap::new();
        refs.insert("alpha".to_string(), 1u32);
        refs.insert("beta".to_string(), 12u32);
        refs.insert("gamma".to_string(), 2u32);

        let full = render(&symbols, &files, &refs, &[], &[], 10_000);
        let b = full.find("src/b.rs").unwrap();
        let c = full.find("src/c.rs").unwrap();
        let a = full.find("src/a.rs").unwrap();
        assert!(b < c && c < a, "{full}");

        let hinted = render(&symbols, &files, &refs, &["alpha".into()], &[], 10_000);
        assert!(hinted.find("src/a.rs").unwrap() < hinted.find("src/b.rs").unwrap());

        let tight = render(&symbols, &files, &refs, &[], &[], 150);
        assert!(tight.len() <= 150 + 80, "budget overshoot: {}", tight.len());
        assert!(tight.contains("more files not shown"));
        assert!(render(&symbols, &files, &refs, &[], &[], 0).is_empty());

        let seeded = render(&symbols, &files, &refs, &[], &["src/a.rs".into()], 10_000);
        assert!(seeded.find("src/a.rs").unwrap() < seeded.find("src/b.rs").unwrap());
    }

    #[test]
    fn folder_map_scopes_to_prefix() {
        let symbols = vec![
            sym("src/a.rs", "alpha", 1),
            sym("src/b.rs", "beta", 1),
            sym("lib/x.rs", "gamma", 1),
        ];
        let files: Vec<String> = ["src/a.rs", "src/b.rs", "lib/x.rs"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let map = render_folder(&symbols, &files, "src", 10_000);
        assert!(map.contains("src/a.rs"));
        assert!(map.contains("src/b.rs"));
        assert!(!map.contains("lib/x.rs"));
    }
}
