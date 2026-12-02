//! 兼容 re-export：static section 正文与组装在 `laji-system-prompt`。

pub use laji_system_prompt::tools;
pub use laji_system_prompt::{
    push_static_sections, ASK_MODE, AUTO_MODE, COMMUNICATION, DEBUG_MODE, INLINE_MODE, LAZY,
    OFF_REPO, OUTPUT_VERBOSITY, PLAN_CLARIFY, PLAN_MODE, READONLY_MODE, REASONING, ROLE_AND_METHOD,
    SUBAGENT,
};
