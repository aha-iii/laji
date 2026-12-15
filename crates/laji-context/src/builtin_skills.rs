//! 客户端内置隐藏技能（编译期嵌入，运行时幂等释放到 `<config_dir>/builtin-skills/`）。
//!
//! 与用户可安装/启停的 `packs/skills`、`global_laji_skills_dir` 物理隔离：
//! 不进市场与注册表 UI，但对模型始终可用，且允许同名 `workspace`/`global` 技能覆盖。

use std::path::Path;

struct BuiltinSkillAsset {
    name: &'static str,
    skill_md: &'static str,
}

const BUILTIN_SKILLS: &[BuiltinSkillAsset] = &[
    BuiltinSkillAsset {
        name: "generative-ui",
        skill_md: include_str!("../builtin_skills/generative-ui/SKILL.md"),
    },
    BuiltinSkillAsset {
        name: "architecture-visual",
        skill_md: include_str!("../builtin_skills/architecture-visual/SKILL.md"),
    },
    BuiltinSkillAsset {
        name: "grill-me",
        skill_md: include_str!("../builtin_skills/grill-me/SKILL.md"),
    },
    BuiltinSkillAsset {
        name: "skill-installer",
        skill_md: include_str!("../builtin_skills/skill-installer/SKILL.md"),
    },
    BuiltinSkillAsset {
        name: "skill-creator",
        skill_md: include_str!("../builtin_skills/skill-creator/SKILL.md"),
    },
];

/// 将内置技能幂等同步到 `target_dir`（仅在缺失或内容变化时写入）。
///
/// 返回是否可作为扫描根目录；若目录不可写（极少数只读环境），静默返回 `false`
/// 而不阻塞主流程。
pub fn sync_builtin_skills(target_dir: &Path) -> bool {
    if std::fs::create_dir_all(target_dir).is_err() {
        return false;
    }
    for asset in BUILTIN_SKILLS {
        let dir = target_dir.join(asset.name);
        if std::fs::create_dir_all(&dir).is_err() {
            continue;
        }
        let path = dir.join("SKILL.md");
        let unchanged = std::fs::read_to_string(&path)
            .map(|existing| existing == asset.skill_md)
            .unwrap_or(false);
        if !unchanged {
            let _ = std::fs::write(&path, asset.skill_md);
        }
    }
    true
}
