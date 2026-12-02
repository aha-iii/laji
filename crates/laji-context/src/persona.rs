//! 工作区级人格覆盖（桌宠）。
//!
//! 桌宠把当前角色的人设写进它自己的工作区（`%APPDATA%\Laji Agent\Pet`），于是那个
//! 工作区里的会话自报「大肥鱼」而不是通用 agent。用户项目工作区不放这个文件，默认
//! 身份逐字不变——覆盖是显式文件驱动的，不靠猜路径。
//!
//! 只替换系统提示里的**身份句**（`builtin::render_role`）：Scope 与执行纪律留在原地，
//! 换掉整段会让桌宠会话丢掉工具使用约束。
//!
//! Code 面（`ROLE_IDENTITY`）与 Chat 面（`CHAT_IDENTITY`）都换：桌宠的闲聊轮会被
//! 意图路由判成 Chat 面，只接 Code 面等于人设对“你好呀”这类话永远不生效。

use std::path::Path;

/// 人格文件相对工作区根的路径。
pub const PERSONA_REL_PATH: &str = ".laji/pet-persona.md";

/// 人格文本上限（字符数）。身份句只需一两句，超长说明写错了文件。
pub const PERSONA_MAX_CHARS: usize = 1200;

/// 读工作区人格；没有文件、空文件、读不动都返回 `None`（= 用默认身份）。
pub fn workspace_persona(workspace: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(workspace.join(".laji").join("pet-persona.md")).ok()?;
    let text = raw.trim_start_matches('\u{feff}').trim();
    if text.is_empty() {
        return None;
    }
    Some(text.chars().take(PERSONA_MAX_CHARS).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_persona(dir: &Path, body: &str) {
        std::fs::create_dir_all(dir.join(".laji")).unwrap();
        std::fs::write(dir.join(PERSONA_REL_PATH), body).unwrap();
    }

    #[test]
    fn missing_file_means_default_identity() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(workspace_persona(tmp.path()), None);
    }

    #[test]
    fn blank_persona_is_treated_as_absent() {
        let tmp = tempfile::tempdir().unwrap();
        write_persona(tmp.path(), "  \n\t\n");
        assert_eq!(workspace_persona(tmp.path()), None);
    }

    #[test]
    fn persona_is_trimmed_and_bom_stripped() {
        let tmp = tempfile::tempdir().unwrap();
        write_persona(tmp.path(), "\u{feff}  You are 大肥鱼，桌宠。 \n");
        assert_eq!(
            workspace_persona(tmp.path()).as_deref(),
            Some("You are 大肥鱼，桌宠。")
        );
    }

    #[test]
    fn overlong_persona_is_clipped_to_the_limit() {
        let tmp = tempfile::tempdir().unwrap();
        write_persona(tmp.path(), &"肥".repeat(PERSONA_MAX_CHARS + 50));
        let text = workspace_persona(tmp.path()).unwrap();
        assert_eq!(text.chars().count(), PERSONA_MAX_CHARS);
    }
}
