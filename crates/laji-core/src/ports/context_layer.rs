//! **Port**：Context Plane 可插层（插件 manifest `context_layers`）。

/// 单条 context layer 贡献。
pub trait ContextLayer: Send + Sync {
    fn id(&self) -> &str;

    /// 数字越小越靠前。
    fn priority(&self) -> i32;

    /// 渲染为 markdown 片段；超 `max_chars` 由实现方截断。
    fn render(&self, max_chars: usize) -> Option<String>;
}
