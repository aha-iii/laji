//! 从插件目录加载的 markdown context layer。

use std::path::PathBuf;

use laji_core::ContextLayer;

/// 文件型 context layer（manifest `contributions.context_layers`）。
pub struct FileContextLayer {
    pub id: String,
    pub priority: i32,
    path: PathBuf,
}

impl FileContextLayer {
    pub fn new(id: String, priority: i32, path: PathBuf) -> Self {
        Self { id, priority, path }
    }
}

impl ContextLayer for FileContextLayer {
    fn id(&self) -> &str {
        &self.id
    }

    fn priority(&self) -> i32 {
        self.priority
    }

    fn render(&self, max_chars: usize) -> Option<String> {
        if max_chars == 0 {
            return None;
        }
        let text = std::fs::read_to_string(&self.path).ok()?;
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return None;
        }
        if trimmed.len() <= max_chars {
            return Some(trimmed.to_string());
        }
        let marker = "\n… (context layer truncated)";
        let mut cut = max_chars.saturating_sub(marker.len());
        while cut > 0 && !trimmed.is_char_boundary(cut) {
            cut -= 1;
        }
        Some(format!("{}{marker}", &trimmed[..cut]))
    }
}
