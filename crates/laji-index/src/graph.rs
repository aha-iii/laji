//! 符号引用图：词法 mention 解析到 `index_symbols` 定义；与 LSP 缓存互补。

use std::collections::HashMap;

use laji_core::AgentResult;

use crate::db::IndexDb;

/// 重建 workspace 内全部 `lexical` 边（索引完成后调用）。
pub fn rebuild_symbol_edges(db: &mut IndexDb, ws: &str) -> AgentResult<()> {
    let symbols = db.all_symbols(ws)?;
    let mut defs_by_key: HashMap<String, Vec<(String, u32)>> = HashMap::new();
    for s in &symbols {
        let key = symbol_key(&s.name);
        defs_by_key
            .entry(key)
            .or_default()
            .push((s.path.clone(), s.start_line));
    }
    let mentions = db.all_symbol_mentions(ws)?;
    db.clear_symbol_edges(ws, "lexical")?;
    for m in mentions {
        let Some(defs) = defs_by_key.get(&m.symbol_key) else {
            continue;
        };
        // 优先同文件定义，否则取行号最小的定义。
        let (def_path, def_line) = defs
            .iter()
            .min_by_key(|(p, line)| {
                let same_file = *p == m.path;
                (!same_file, *line)
            })
            .cloned()
            .unwrap();
        db.insert_symbol_edge(
            ws,
            &m.path,
            m.line,
            &m.symbol_key,
            &def_path,
            def_line,
            "lexical",
        )?;
    }
    Ok(())
}

fn symbol_key(name: &str) -> String {
    name.rsplit("::")
        .next()
        .unwrap_or(name)
        .rsplit('.')
        .next()
        .unwrap_or(name)
        .to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn symbol_key_takes_last_segment() {
        assert_eq!(symbol_key("crate::ContextBudget"), "contextbudget");
        assert_eq!(symbol_key("Widget.render"), "render");
    }
}
