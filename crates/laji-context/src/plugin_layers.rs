//! Plugin-contributed context layers (`{config_dir}/context-layers/*.md`).

use crate::text::clip_chars;
use std::path::{Path, PathBuf};

use laji_core::config_dir;

#[derive(Debug, Clone)]
pub struct ContextLayerChunk {
    pub id: String,
    pub source: PathBuf,
    pub content: String,
}

pub fn discover_context_layers() -> Vec<ContextLayerChunk> {
    discover_context_layers_in(&config_dir())
}

fn discover_context_layers_in(config: &Path) -> Vec<ContextLayerChunk> {
    let Ok(entries) = std::fs::read_dir(config.join("context-layers")) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && p.extension().map(|e| e == "md").unwrap_or(false))
        .collect();
    files.sort();
    files.into_iter().filter_map(parse_layer_file).collect()
}

pub fn load_plugin_context_layers(max_chars: usize) -> Option<String> {
    load_plugin_context_layers_in(&config_dir(), max_chars)
}

fn load_plugin_context_layers_in(config: &Path, max_chars: usize) -> Option<String> {
    let layers = discover_context_layers_in(config);
    if layers.is_empty() {
        return None;
    }
    let mut out = String::from("Supplemental context from installed plugin packs:\n\n");
    let mut remaining = max_chars.saturating_sub(out.len());
    for layer in layers {
        let header = format!("## Layer: {} ({})\n\n", layer.id, layer.source.display());
        if header.len() > remaining {
            out.push_str("\n<!-- further plugin context layers omitted: budget exhausted -->\n");
            break;
        }
        remaining -= header.len();
        out.push_str(&header);
        if layer.content.len() <= remaining {
            remaining -= layer.content.len();
            out.push_str(&layer.content);
        } else {
            out.push_str(&clip_chars(&layer.content, remaining));
            out.push_str("\n<!-- truncated: context budget exhausted -->\n");
            remaining = 0;
        }
        out.push_str("\n\n");
    }
    Some(out.trim_end().to_string())
}

fn parse_layer_file(path: PathBuf) -> Option<ContextLayerChunk> {
    let raw = std::fs::read_to_string(&path).ok()?;
    let (front, body) = split_front_matter(&raw);
    let id = parse_yaml_line(front, "id").or_else(|| {
        path.file_stem()
            .and_then(|s| s.to_str())
            .map(|s| s.to_string())
    })?;
    let body = body.trim();
    if body.is_empty() {
        return None;
    }
    Some(ContextLayerChunk {
        id,
        source: path,
        content: body.to_string(),
    })
}

fn parse_yaml_line(front: &str, key: &str) -> Option<String> {
    let prefix = format!("{key}:");
    front.lines().find_map(|l| {
        let t = l.trim();
        t.strip_prefix(&prefix).map(|v| v.trim().to_string())
    })
}

fn split_front_matter(raw: &str) -> (&str, &str) {
    let trimmed = raw.trim_start_matches('\u{feff}');
    let Some(rest) = trimmed.strip_prefix("---") else {
        return ("", trimmed);
    };
    let rest = rest
        .strip_prefix('\n')
        .or_else(|| rest.strip_prefix("\r\n"));
    let Some(rest) = rest else {
        return ("", trimmed);
    };
    let Some(end) = rest.find("\n---") else {
        return ("", trimmed);
    };
    let front = &rest[..end];
    let body = &rest[end + 4..];
    (front, body)
}

// 裁剪实现已收敛到 `crate::text`（唯一实现，字符口径 + 边界安全）。
// 曾在此处的私有副本因「判定用字节、切取用字符」出现过预算静默失效，勿再就地重写。

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_layers_from_config_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("context-layers");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("com.test--crm.md"),
            "---\nid: crm\n---\nCRM layer body",
        )
        .unwrap();
        let text = load_plugin_context_layers_in(tmp.path(), 10_000).unwrap();
        assert!(text.contains("CRM layer body"));
    }
}
