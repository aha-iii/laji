//! Laji 工作区规则与技能目录（与 Cursor `.cursor/*` 无关）。
//!
//! | 用途 | 路径 |
//! |------|------|
//! | Run 注入规则 | `<workspace>/.laji/rules/*.{md,mdc}` |
//! | Skill 发现 | `<workspace>/.laji/skills/*/SKILL.md` 与 `<config_dir>/skills/*/SKILL.md` |
//!
//! 全局 `config_dir()/user-rules/` 仅 CLI/桌面编辑入口，**不**注入 agent system prompt；
//! 全局技能目录则会注入（工作区同名技能优先）。

use std::path::{Path, PathBuf};

/// 工作区内 Laji 元数据目录；不进入索引与 `list_dir` / `glob` 遍历。
pub const LAJI_DIR: &str = ".laji";
/// 工作区规则目录名（完整路径 `.laji/rules/`）。
pub const USER_RULES_DIR: &str = "rules";
/// 工作区技能目录名（完整路径 `.laji/skills/`）。
pub const LAJI_SKILLS_DIR: &str = "skills";
/// 全局 User Rules 目录名（完整路径 `<config_dir>/user-rules/`；勿与插件 `rules/` 混用）。
pub const GLOBAL_USER_RULES_DIR: &str = "user-rules";
/// 空目录时 Desktop / CLI 打开的默认文件名。
pub const USER_RULES_DEFAULT_FILE: &str = "user.md";

pub fn workspace_user_rules_dir(workspace: &Path) -> PathBuf {
    workspace.join(LAJI_DIR).join(USER_RULES_DIR)
}

pub fn workspace_laji_skills_dir(workspace: &Path) -> PathBuf {
    workspace.join(LAJI_DIR).join(LAJI_SKILLS_DIR)
}

pub fn workspace_user_rules_default_file(workspace: &Path) -> PathBuf {
    workspace_user_rules_dir(workspace).join(USER_RULES_DEFAULT_FILE)
}

pub fn global_user_rules_dir() -> PathBuf {
    crate::config::config_dir().join(GLOBAL_USER_RULES_DIR)
}

/// 客户端内置隐藏技能目录（完整路径 `<config_dir>/builtin-skills/`）。
///
/// 与用户可安装/启停的 `skills/`（`global_laji_skills_dir`）物理隔离，不在市场和
/// 注册表 UI 中展示；由 `laji-context` 在运行时自动释放并作为只读根提供给 `read_file`。
pub const LAJI_BUILTIN_SKILLS_DIR: &str = "builtin-skills";

/// 全局技能目录（完整路径 `<config_dir>/skills/`）。
///
/// 与桌面端 `globalSkillsDir()` 同根：daemon 发现与 UI 列表读写共用这一份目录，
/// 用户在「技能」页装的全局技能因此对模型可见。同名技能以工作区 `.laji/skills` 为准。
pub fn global_laji_skills_dir() -> PathBuf {
    crate::config::config_dir().join(LAJI_SKILLS_DIR)
}

/// 客户端内置隐藏技能目录（`<config_dir>/builtin-skills/`）。
pub fn builtin_laji_skills_dir() -> PathBuf {
    crate::config::config_dir().join(LAJI_BUILTIN_SKILLS_DIR)
}

pub fn global_user_rules_default_file() -> PathBuf {
    global_user_rules_dir().join(USER_RULES_DEFAULT_FILE)
}
