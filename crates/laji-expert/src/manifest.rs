//! 专家 frontmatter 字段类型（与 `laji-context::experts` 解析结果对齐）。

/// YAML 列表字段：区分「未声明」与「显式空列表」。
///
/// | 变体 | `mcp_servers` / `skills` 语义 |
/// |------|--------------------------------|
/// | [`Omit`](Self::Omit) | 继承父 Run / 不额外过滤 |
/// | [`Set`](Self::Set) | 显式列表（可为空） |
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum ExpertListField {
    #[default]
    Omit,
    Set(Vec<String>),
}

impl ExpertListField {
    pub fn is_explicit_empty(&self) -> bool {
        matches!(self, Self::Set(v) if v.is_empty())
    }

    pub fn as_slice(&self) -> Option<&[String]> {
        match self {
            Self::Omit => None,
            Self::Set(v) => Some(v.as_slice()),
        }
    }
}

/// 专家包快照（无磁盘路径）；由 context 层从 `ExpertManifest` 转换。
#[derive(Debug, Clone)]
pub struct ExpertManifestSnapshot {
    pub id: String,
    pub name: String,
    pub description: String,
    /// 委派触发条件（catalog 注入主 Agent；persona 不重复）。
    pub when: Vec<String>,
    /// 禁止委派条件（catalog 注入主 Agent）。
    pub not_when: Vec<String>,
    /// persona 正文；prompt 注入在 context 层完成。
    pub body: String,
    pub preset: Option<String>,
    pub model: Option<String>,
    /// 非空时与 Run 工具集求交；空 vec = 不额外收窄。
    pub tools: Vec<String>,
    pub mcp_servers: ExpertListField,
    pub skills: ExpertListField,
}

/// 子 Run / Id 模式下 skills catalog 过滤。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum ExpertSkillFilter {
    /// 沿用 preset + Composer `@skill` hints。
    #[default]
    Inherit,
    /// 专家显式 `skills: []` — 不注入 skills 目录。
    DenyAll,
    /// 专家显式列表 — catalog 仅保留已安装且 enabled 的 id。
    Allowlist(Vec<String>),
}
