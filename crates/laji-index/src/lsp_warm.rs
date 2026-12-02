//! 索引完成后预热 LSP 引用缓存，写入 `index_lsp_locations`。
//!
//! 优先级：IDE 桥 HTTP（`LAJI_IDE_BRIDGE`）→ 独立 batch LSP（[`super::lsp_batch`]）。

use std::path::Path;

use reqwest::blocking::Client;
use tracing::{debug, warn};

use crate::db::SymbolRow;
use crate::Indexer;

const BRIDGE_TIMEOUT_SECS: u64 = 6;

#[derive(serde::Deserialize)]
struct BridgeResponse {
    #[serde(default)]
    locations: Vec<BridgeLocation>,
}

#[derive(serde::Deserialize)]
struct BridgeLocation {
    path: String,
    line: u32,
    column: u32,
}

/// 索引完成后统一入口：IDE 桥优先，否则 batch LSP。
pub fn warm_lsp_cache(
    indexer: &Indexer,
    workspace: &Path,
    symbols: &[SymbolRow],
    max_symbols: usize,
    batch_enabled: bool,
) {
    if max_symbols == 0 || symbols.is_empty() {
        return;
    }
    if let Ok(bridge) = std::env::var("LAJI_IDE_BRIDGE") {
        if !bridge.trim().is_empty() {
            warm_references_via_bridge(indexer, workspace, &bridge, symbols, max_symbols);
            return;
        }
    }
    if batch_enabled {
        super::lsp_batch::warm_batch_references_blocking(indexer, workspace, symbols, max_symbols);
    }
}

/// 经 VS Code IDE 桥 HTTP 拉取 references。
fn warm_references_via_bridge(
    indexer: &Indexer,
    workspace: &Path,
    bridge_base: &str,
    symbols: &[SymbolRow],
    max_symbols: usize,
) {
    if max_symbols == 0 || symbols.is_empty() || bridge_base.trim().is_empty() {
        return;
    }
    let http = match Client::builder()
        .timeout(std::time::Duration::from_secs(BRIDGE_TIMEOUT_SECS))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            warn!(error = %e, "lsp warm: http client");
            return;
        }
    };
    let base = bridge_base.trim_end_matches('/');
    let mut warmed = 0usize;
    for sym in symbols.iter().take(max_symbols) {
        let url = format!("{base}/lsp");
        let resp = match http
            .get(&url)
            .query(&[
                ("path", sym.path.as_str()),
                ("line", &sym.start_line.to_string()),
                ("column", "1"),
                ("query", "references"),
            ])
            .send()
        {
            Ok(r) => r,
            Err(e) => {
                debug!(symbol = %sym.name, error = %e, "lsp warm skip");
                continue;
            }
        };
        if !resp.status().is_success() {
            continue;
        }
        let body: BridgeResponse = match resp.json() {
            Ok(b) => b,
            Err(_) => continue,
        };
        if body.locations.is_empty() {
            continue;
        }
        let locs: Vec<(String, u32, u32)> = body
            .locations
            .into_iter()
            .map(|l| (l.path, l.line, l.column.max(1)))
            .collect();
        if indexer
            .store_lsp_cache(
                workspace,
                &sym.path,
                sym.start_line,
                1,
                "references",
                &sym.name,
                &locs,
            )
            .is_ok()
        {
            warmed += 1;
        }
    }
    if warmed > 0 {
        debug!(warmed, max = max_symbols, "lsp reference cache warmed");
    }
}
