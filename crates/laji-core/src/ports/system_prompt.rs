//! System prompt Composer 与 Section 贡献者 Port。

use crate::domain::system_prompt::{ContributorTrust, SectionSlot, SystemPromptInput};

/// 单段 static prompt 贡献（插件或内置）。
pub trait PromptSectionContributor: Send + Sync {
    fn id(&self) -> &str;
    fn slot(&self) -> SectionSlot;
    /// 同 slot 内升序拼接。
    fn priority(&self) -> i32;
    fn trust(&self) -> ContributorTrust;
    fn applies(&self, input: &SystemPromptInput<'_>) -> bool;
    fn render(&self, input: &SystemPromptInput<'_>) -> Option<String>;
    fn varies_with_user_prompt(&self) -> bool {
        false
    }
}

/// 组装 static system 文本；dynamic 由 `laji-context` 负责。
pub trait SystemPromptComposerPort: Send + Sync {
    fn compose_static(&self, input: SystemPromptInput<'_>) -> String;

    /// Return (stable instructions, instructions selected by the current user request).
    fn compose_envelope(&self, input: SystemPromptInput<'_>) -> (String, String) {
        (self.compose_static(input), String::new())
    }
}
