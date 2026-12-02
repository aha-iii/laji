//! Static system prompt：section 正文 + DefaultComposer + Section 注册表。
//!
//! Dynamic 上下文（repo map、rules 正文、@ 附件）仍在 `laji-context`。

mod chat_role;
pub mod companion;
mod composer;
pub mod contributors;
mod file_section;
mod injection;
pub mod profile;
pub mod profile_catalog;
pub mod registry;
pub mod run_shape;
pub mod sections;

pub use chat_role::{CHAT_IDENTITY, CHAT_ROLE};
pub use companion::{compose as compose_companion, CompanionPromptInput};
pub use composer::Composer;
pub use file_section::FilePromptSectionContributor;
pub use profile::PromptProfileId;
pub use profile_catalog::{ProfileCatalogError, PromptProfileCatalog};
pub use registry::PromptSectionRegistry;
pub use run_shape::{resolve_run_shape, ModeId, RunShape, SceneId};
pub use sections::tools;
pub use sections::{
    push_static_sections, ASK_MODE, AUTO_MODE, COMMUNICATION, DEBUG_MODE, INLINE_MODE,
    OUTPUT_VERBOSITY, PLAN_CLARIFY, PLAN_MODE, READONLY_MODE, REASONING, ROLE_AND_METHOD, SUBAGENT,
};
pub use sections::{LAZY, OFF_REPO};

use laji_core::{SystemPromptComposerPort, SystemPromptInput};

/// 进程内默认 Composer（含内置 contributors + builtin.toml catalog）。
pub fn default_composer() -> Composer {
    Composer::new()
}

/// 用指定 catalog 组装 static system（测试 / overlay 验收）。
pub fn compose_static_with_catalog(
    catalog: &PromptProfileCatalog,
    input: SystemPromptInput<'_>,
) -> String {
    Composer::with_registry_and_catalog(
        PromptSectionRegistry::with_builtins(),
        std::sync::Arc::new(catalog.clone()),
    )
    .compose_static(input)
}

/// 组装 static system 文本；`profile_name` 为空时由 catalog `[routes]` 解析。
pub fn compose_static(input: SystemPromptInput<'_>) -> String {
    default_composer().compose_static(input)
}
