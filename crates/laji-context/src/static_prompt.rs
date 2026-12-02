//! `PromptOptions` → [`StaticPromptOptions`] 映射。

use laji_core::StaticPromptOptions;

use crate::PromptOptions;

pub fn static_prompt_options(opts: &PromptOptions) -> StaticPromptOptions {
    StaticPromptOptions {
        // 人格覆盖由调用方（`compose`）读工作区后注入；映射本身不碰 IO。
        role_override: None,
        approval_mode: opts.approval_mode,
        inline_mode: opts.inline_mode,
        subagent_kind: opts.subagent_kind.clone(),
        off_repo_prompt_guard: opts.off_repo_prompt_guard,
        composer_inference: opts.composer_inference,
        injection_mode: opts.injection_mode,
        chat_surface_active: opts.chat_policy.active,
        schedule_job_id: opts.schedule_job_id.clone(),
        confirm_before_edit: opts.confirm_before_edit,
        hints: opts.hints.clone(),
    }
}
