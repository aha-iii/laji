//! Profile 目录：TOML 定义 slots + contributor 白名单（非 Rust 硬编码场景配方）。

use std::collections::{HashMap, HashSet};
use std::path::Path;

use laji_core::{SectionSlot, StaticPromptOptions};
use serde::Deserialize;

const BUILTIN_TOML: &str = include_str!("../profiles/builtin.toml");

#[derive(Debug, Clone, Deserialize)]
struct ProfileFile {
    #[serde(default)]
    routes: HashMap<String, String>,
    #[serde(default)]
    profiles: HashMap<String, ProfileSpecRaw>,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct ProfileSpecRaw {
    #[serde(default)]
    extends: String,
    #[serde(default)]
    slots: Vec<String>,
    #[serde(default)]
    contributors: Vec<String>,
    #[serde(default)]
    contributors_add: Vec<String>,
    #[serde(default)]
    contributors_remove: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ResolvedProfileSpec {
    pub slots: HashSet<SectionSlot>,
    pub contributors: HashSet<String>,
}

#[derive(Debug, Clone)]
pub struct PromptProfileCatalog {
    routes: HashMap<String, String>,
    profiles: HashMap<String, ResolvedProfileSpec>,
}

#[derive(Debug, thiserror::Error)]
pub enum ProfileCatalogError {
    #[error("parse toml: {0}")]
    Toml(#[from] toml::de::Error),
    #[error("read file: {0}")]
    Io(#[from] std::io::Error),
    #[error("unknown profile {0}")]
    UnknownProfile(String),
    #[error("profile extends cycle or missing base: {0}")]
    Extends(String),
    #[error("unknown slot {0}")]
    UnknownSlot(String),
    #[error("route `{route}` points to unknown profile `{profile}`")]
    RouteToUnknownProfile { route: String, profile: String },
    #[error("profile `{profile}` references unregistered contributor `{contributor}`")]
    UnknownContributor {
        profile: String,
        contributor: String,
    },
    #[error(
        "profile `{profile}` whitelists contributor `{contributor}` (slot `{slot}`) but its `slots` does not allow that slot"
    )]
    ContributorSlotNotAllowed {
        profile: String,
        contributor: String,
        slot: String,
    },
    #[error("required route key `{route}` is missing; every approval mode must map to a profile")]
    MissingRoute { route: String },
    #[error(
        "profile `{profile}` allows the `mode` slot but does not whitelist `{contributor}` \
         (mode `{mode}`) — that mode's Run would silently lose its `# Mode:` manual"
    )]
    ModeContributorMissing {
        profile: String,
        contributor: String,
        mode: String,
    },
    #[error(
        "profile `{profile}` does not whitelist `# Visualizations`; every surface profile must \
         ship it — the tool-loop stage is the de-facto final-answer stage, so dropping it here \
         means the model never sees the rule (see \
         docs/design/prompt-profile-cut-and-visualizations-gap.md)"
    )]
    VisualizationsMissing { profile: String },
    #[error(
        "profile `{profile}` is a Chat-surface profile but does not whitelist \
         `builtin:chat_tools`; without it the model's only tool prior is the denial in `# Role` \
         and it answers \"I have no web access\" while holding `builtin:web_search`"
    )]
    ChatToolsMissing { profile: String },
}

/// 面标识：一个 profile 属于 Code 面还是 Chat 面，由它的 role contributor 判定。
const CODE_ROLE: &str = "builtin:role_code";
const CHAT_ROLE: &str = "builtin:role_chat";
/// Chat 面**必须**携带的联网工具说明段。
const CHAT_TOOLS: &str = "builtin:chat_tools";
/// 各面**必须**始终携带的载体选择段（`# Visualizations`）。
const CODE_VISUALIZATIONS: &str = "builtin:visualizations";
const CHAT_VISUALIZATIONS: &str = "builtin:visualizations_chat";

/// 必须存在的 `[routes]` key：全部模式 + Chat 面。
///
/// 刻意不提供 `default` 兜底 —— 兜底会把"漏配某种模式"从**启动失败**降级成
/// **静默走在错误的 profile 上**，这正是改造前 `code_default` 那种裸奔 run 的成因。
fn required_route_keys() -> Vec<&'static str> {
    let mut keys: Vec<&'static str> = crate::run_shape::ModeId::ALL
        .iter()
        .map(|m| m.route_key())
        .collect();
    keys.push("chat_surface");
    keys
}

impl PromptProfileCatalog {
    pub fn builtin() -> Result<Self, ProfileCatalogError> {
        Self::parse(BUILTIN_TOML)
    }

    /// 解析 TOML 文本（测试 / 内置）。
    pub fn parse(text: &str) -> Result<Self, ProfileCatalogError> {
        let file: ProfileFile = toml::from_str(text)?;
        let mut resolved: HashMap<String, ResolvedProfileSpec> = HashMap::new();
        for name in file.profiles.keys() {
            resolve_one(name, &file.profiles, &mut resolved)?;
        }
        Ok(Self {
            routes: file.routes,
            profiles: resolved,
        })
    }

    /// 内置 + 可选 overlay 文件（`routes` 按键覆盖；`profiles` 按名覆盖整段定义）。
    pub fn load_builtin_with_overlay(path: Option<&Path>) -> Result<Self, ProfileCatalogError> {
        let mut base: ProfileFile = toml::from_str(BUILTIN_TOML)?;
        if let Some(p) = path.filter(|p| p.is_file()) {
            let overlay = std::fs::read_to_string(p)?;
            let over: ProfileFile = toml::from_str(&overlay)?;
            for (k, v) in over.routes {
                base.routes.insert(k, v);
            }
            for (k, v) in over.profiles {
                base.profiles.insert(k, v);
            }
        }
        let mut resolved: HashMap<String, ResolvedProfileSpec> = HashMap::new();
        for name in base.profiles.keys() {
            resolve_one(name, &base.profiles, &mut resolved)?;
        }
        Ok(Self {
            routes: base.routes,
            profiles: resolved,
        })
    }

    /// 全仓唯一的「模式 → profile」判定入口。
    ///
    /// 模式/场景由 [`crate::run_shape::resolve_run_shape`] 单点判定；此处只负责把
    /// [`crate::run_shape::ModeId`] 映射到 `[routes]` 的 key。不要在这里再读 opts 的 bool。
    pub fn resolve_profile_name(&self, opts: &StaticPromptOptions) -> &str {
        let shape = crate::run_shape::resolve_run_shape(opts);
        let key = if shape.has(crate::run_shape::SceneId::Chat) {
            "chat_surface"
        } else {
            shape.mode.route_key()
        };
        self.routes
            .get(key)
            .map(String::as_str)
            // 不可达：`validate()` 的 V8 已断言每个模式 key 都有路由。这里保留一个
            // 指向中性 profile 的兜底，是为了让"未 validate 的临时 catalog"不至于 panic。
            .unwrap_or("code")
    }

    /// 所有已解析 profile 名（测试 / 校验用）。
    pub fn profile_names(&self) -> impl Iterator<Item = &str> {
        self.profiles.keys().map(String::as_str)
    }

    /// 该 profile 允许的 slot 集合。
    pub fn slots_of(&self, profile_name: &str) -> Option<&HashSet<SectionSlot>> {
        self.profiles.get(profile_name).map(|p| &p.slots)
    }

    /// 该 profile 允许的 contributor 白名单。
    pub fn contributors_of(&self, profile_name: &str) -> Option<&HashSet<String>> {
        self.profiles.get(profile_name).map(|p| &p.contributors)
    }

    /// 加载期 fail-fast 校验：把"拼错的 id / slot 与白名单打架"变成启动失败，
    /// 而不是运行期静默丢段。
    ///
    /// - **V11** Chat 面 profile 必须带 `builtin:chat_tools` —— 否则"你确实有联网工具"
    ///   这条正面证据消失，模型只剩 `# Role` 的否定句可依；
    /// - **V9** 凡允许 `mode` 槽的 profile，必须白名单**全部**模式 contributor ——
    ///   模式由 `approval_mode` 单点判定，profile 白名单不得再当第二真相源；
    /// - **V8** 每种模式（+ Chat 面）都必须有路由 —— 缺一种就是启动失败；
    /// - **V7** 每条 `[routes]` 指向的 profile 必须存在；
    /// - **V1** 每个 profile 白名单里的 contributor 必须已在 registry 注册；
    /// - **V2** 每个被白名单的 contributor，其 `slot()` 必须在该 profile 的 `slots` 内。
    pub fn validate(
        &self,
        registry: &crate::registry::PromptSectionRegistry,
    ) -> Result<(), ProfileCatalogError> {
        for key in required_route_keys() {
            if !self.routes.contains_key(key) {
                return Err(ProfileCatalogError::MissingRoute {
                    route: key.to_string(),
                });
            }
        }
        for (route, profile) in &self.routes {
            if !self.profiles.contains_key(profile) {
                return Err(ProfileCatalogError::RouteToUnknownProfile {
                    route: route.clone(),
                    profile: profile.clone(),
                });
            }
        }
        for (profile, spec) in &self.profiles {
            for contributor in &spec.contributors {
                let Some(slot) = registry.slot_of(contributor) else {
                    return Err(ProfileCatalogError::UnknownContributor {
                        profile: profile.clone(),
                        contributor: contributor.clone(),
                    });
                };
                if !spec.slots.contains(&slot) {
                    return Err(ProfileCatalogError::ContributorSlotNotAllowed {
                        profile: profile.clone(),
                        contributor: contributor.clone(),
                        slot: format!("{slot:?}"),
                    });
                }
            }
        }
        // V9：mode 槽一旦开放，五个模式的 contributor 必须齐 —— 「实际模式」与
        // 「profile 白名单」不允许再有第二个真相源。
        for (profile, spec) in &self.profiles {
            if !spec.slots.contains(&SectionSlot::Mode) {
                continue;
            }
            for mode in crate::run_shape::ModeId::ALL {
                let contributor = mode.mode_contributor_id();
                if !spec.contributors.contains(contributor) {
                    return Err(ProfileCatalogError::ModeContributorMissing {
                        profile: profile.clone(),
                        contributor: contributor.to_string(),
                        mode: mode.as_str().to_string(),
                    });
                }
            }
        }
        // V10：每个"面"的 profile 必须始终带着 `# Visualizations`。
        //
        // 工具环（`code_tool_loop`）是 Code 面每一轮都走的阶段 —— 终稿 profile 的判据是
        // "本轮 tools 为空"（runtime 的 `prompt_phase_split` 分支），而模型不调终结工具、
        // 直接出文本时这条永远不成立。所以工具环就是事实上的终稿阶段。曾经把它从
        // `code_tool_loop` 的移除清单里砍掉，"何时该画图"的规则命中率因此跌到 0.2%
        // （181 会话 / 5301 次请求实测仅 9 次），且模型会从 `# Reasoning` 段的
        // "flow / mermaid 属于最终消息"一句误推出"画图是被允许的"，进而错误地自我归因。
        for (profile, spec) in &self.profiles {
            let required = if spec.contributors.contains(CODE_ROLE) {
                Some(CODE_VISUALIZATIONS)
            } else if spec.contributors.contains(CHAT_ROLE) {
                Some(CHAT_VISUALIZATIONS)
            } else {
                None
            };
            if let Some(required) = required {
                if !spec.contributors.contains(required) {
                    return Err(ProfileCatalogError::VisualizationsMissing {
                        profile: profile.clone(),
                    });
                }
            }
        }
        // V11：Chat 面必须带 `builtin:chat_tools`。
        //
        // 该段是"本轮你确实有联网工具"的**唯一**正面证据 —— Chat 面不加载
        // `# Available tools`（`builtin:tool_inventory` 是 is_code），而
        // `[context] slim_tool_schema`（默认 true）会把工具 description 置空。
        // 删掉它，`# Role` 里那句工具先验就重新变成纯否定句，模型又会回答
        // "我没有联网工具"（181 会话实测 3 次）。见 `sections::chat_tools_section`。
        for (profile, spec) in &self.profiles {
            if spec.contributors.contains(CHAT_ROLE) && !spec.contributors.contains(CHAT_TOOLS) {
                return Err(ProfileCatalogError::ChatToolsMissing {
                    profile: profile.clone(),
                });
            }
        }
        Ok(())
    }

    pub fn profile(&self, name: &str) -> Result<&ResolvedProfileSpec, ProfileCatalogError> {
        self.profiles
            .get(name)
            .ok_or_else(|| ProfileCatalogError::UnknownProfile(name.to_string()))
    }

    pub fn allows_slot(&self, profile_name: &str, slot: SectionSlot) -> bool {
        self.profiles
            .get(profile_name)
            .map(|p| p.slots.contains(&slot))
            .unwrap_or(false)
    }

    pub fn allows_contributor(&self, profile_name: &str, contributor_id: &str) -> bool {
        self.profiles
            .get(profile_name)
            .map(|p| p.contributors.contains(contributor_id))
            .unwrap_or(false)
    }
}

fn resolve_one(
    name: &str,
    raw: &HashMap<String, ProfileSpecRaw>,
    cache: &mut HashMap<String, ResolvedProfileSpec>,
) -> Result<(), ProfileCatalogError> {
    if cache.contains_key(name) {
        return Ok(());
    }
    let spec = raw
        .get(name)
        .ok_or_else(|| ProfileCatalogError::UnknownProfile(name.to_string()))?;

    let mut slots = HashSet::new();
    let mut contributors = HashSet::new();

    if !spec.extends.trim().is_empty() {
        resolve_one(spec.extends.trim(), raw, cache)?;
        let base = cache
            .get(spec.extends.trim())
            .ok_or_else(|| ProfileCatalogError::Extends(spec.extends.clone()))?;
        slots = base.slots.clone();
        contributors = base.contributors.clone();
    }

    for s in &spec.slots {
        slots.insert(parse_slot(s)?);
    }
    for c in &spec.contributors {
        contributors.insert(c.clone());
    }
    for c in &spec.contributors_add {
        contributors.insert(c.clone());
    }
    for c in &spec.contributors_remove {
        contributors.remove(c);
    }

    cache.insert(
        name.to_string(),
        ResolvedProfileSpec {
            slots,
            contributors,
        },
    );
    Ok(())
}

fn parse_slot(s: &str) -> Result<SectionSlot, ProfileCatalogError> {
    match s.trim().to_ascii_lowercase().as_str() {
        "role" => Ok(SectionSlot::Role),
        "communication" => Ok(SectionSlot::Communication),
        "verbosity" => Ok(SectionSlot::Verbosity),
        "reasoning" => Ok(SectionSlot::Reasoning),
        "mode" => Ok(SectionSlot::Mode),
        "output_guide" | "outputguide" => Ok(SectionSlot::OutputGuide),
        "scene_policy" | "scenepolicy" => Ok(SectionSlot::ScenePolicy),
        "tools_method" | "toolsmethod" => Ok(SectionSlot::ToolsMethod),
        "extension" => Ok(SectionSlot::Extension),
        other => Err(ProfileCatalogError::UnknownSlot(other.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compose_static_with_catalog;
    use crate::PromptSectionRegistry;
    use laji_core::SystemPromptInput;

    #[test]
    fn chat_profile_from_toml_keeps_reply_format() {
        let cat = PromptProfileCatalog::builtin().unwrap();
        let opts = StaticPromptOptions {
            chat_surface_active: true,
            ..Default::default()
        };
        let name = cat.resolve_profile_name(&opts);
        assert_eq!(name, "chat_zero_tool");
        let s = compose_static_with_catalog(
            &cat,
            SystemPromptInput {
                tools: &[],
                opts: &opts,
                user_prompt: "hello",
                profile_name: Some(name),
            },
        );
        assert!(s.contains("Conversational, direct replies"));
        assert!(s.contains("# Visualizations"));
        // Reply format is global: the zero-tool surface gets it too, in the same file.
        assert!(s.contains("# Final answers"));
        assert!(s.contains("# Reasoning (internal thought stream)"));
    }

    #[test]
    fn tool_loop_profile_omits_user_facing_verbosity() {
        let cat = PromptProfileCatalog::builtin().unwrap();
        let opts = StaticPromptOptions {
            approval_mode: laji_core::ApprovalMode::Auto,
            ..Default::default()
        };
        let full = compose_static_with_catalog(
            &cat,
            SystemPromptInput {
                tools: &[],
                opts: &opts,
                user_prompt: "task",
                profile_name: Some("code"),
            },
        );
        let slim = compose_static_with_catalog(
            &cat,
            SystemPromptInput {
                tools: &[],
                opts: &opts,
                user_prompt: "task",
                profile_name: Some("code_tool_loop"),
            },
        );
        assert!(full.contains("# Output verbosity (default)"));
        assert!(full.contains("# Visualizations"));
        assert!(!slim.contains("# Output verbosity (default)"));
        // Media choice is deliberately **not** trimmed here. The tool-loop stage is the
        // de-facto final-answer stage: the `code_user_final` switch keys on "this turn's
        // tools are empty", which never holds when the model answers without calling a
        // terminal tool. Dropping `# Visualizations` from this stage once cost the rule
        // 99.8% of its reach (9 hits in 5301 requests) — see
        // docs/design/prompt-profile-cut-and-visualizations-gap.md and catalog V10.
        assert!(slim.contains("# Visualizations"));
        // The stage trims user-facing tone/length/media — but the reply **format**
        // (conclusion + reasoning) stays; splitting it into its own contributor is
        // exactly what keeps it out of `contributors_remove`.
        assert!(slim.contains("# Final answers"));
        assert!(slim.contains("# Reasoning (internal thought stream)"));
        assert!(slim.len() < full.len());
    }

    #[test]
    fn overlay_replaces_route() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("overlay.toml");
        std::fs::write(
            &path,
            r#"
[routes]
chat_surface = "code"
"#,
        )
        .unwrap();
        let cat = PromptProfileCatalog::load_builtin_with_overlay(Some(&path)).unwrap();
        let opts = StaticPromptOptions {
            chat_surface_active: true,
            ..Default::default()
        };
        assert_eq!(cat.resolve_profile_name(&opts), "code");
    }

    /// Hot-swap proof for the ① + ② tier: a config-level overlay swaps **one**
    /// reply-format section out of a live profile, with no recompile, and leaves the
    /// other untouched. This is the concrete payoff of keeping the conclusion in its own
    /// contributor rather than buried inside `# Communication`.
    ///
    /// Recipe note: the overlay is **replace-by-name**, not merge
    /// (`load_builtin_with_overlay` does `base.profiles.insert`), so you re-declare a
    /// profile — here the `code_auto` alias, which already equals `code` — with
    /// `extends` + `contributors_remove`. Patching `[profiles.code]` in place is *not*
    /// possible from an overlay: that would blank out the whole profile.
    #[test]
    fn overlay_can_swap_one_format_section() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("overlay.toml");
        std::fs::write(
            &path,
            r#"
[profiles.code_auto]
extends = "code"
contributors_remove = ["builtin:conclusion"]
"#,
        )
        .unwrap();
        let cat = PromptProfileCatalog::load_builtin_with_overlay(Some(&path)).unwrap();
        let opts = StaticPromptOptions {
            approval_mode: laji_core::ApprovalMode::Auto,
            ..Default::default()
        };
        let s = compose_static_with_catalog(
            &cat,
            SystemPromptInput {
                tools: &[],
                opts: &opts,
                user_prompt: "task",
                profile_name: Some("code_auto"),
            },
        );
        assert!(
            !has_own_line(&s, "# Final answers"),
            "the overlay failed to swap out just the conclusion section"
        );
        assert!(
            has_own_line(&s, "# Reasoning (internal thought stream)"),
            "removing one reply-format section must not disturb the other"
        );
        assert!(
            has_own_line(&s, "# Communication"),
            "the rest of the profile must survive the swap"
        );
    }

    /// A stale overlay that still declares the deleted `reply_language` slot must fail at
    /// load time instead of being silently ignored.
    ///
    /// The slot used to exist in `SectionSlot` and in `parse_slot`, but no contributor ever
    /// rendered it and no built-in profile declared it — reply language is injected by
    /// `laji-context` at append time (`reply_language.rs` → `static_parts`). Two mechanisms
    /// for one thing is the exact defect class this project keeps removing; deleting the
    /// slot is what turns a stale overlay from "silently does nothing" into a startup error.
    #[test]
    fn overlay_declaring_removed_reply_language_slot_fails_loudly() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("overlay.toml");
        std::fs::write(
            &path,
            r#"
[profiles.code_auto]
slots = ["reply_language"]
"#,
        )
        .unwrap();
        let err = PromptProfileCatalog::load_builtin_with_overlay(Some(&path)).unwrap_err();
        assert!(
            matches!(err, ProfileCatalogError::UnknownSlot(ref s) if s == "reply_language"),
            "expected UnknownSlot(\"reply_language\"), got {err:?}"
        );
    }

    /// **V11**：Chat 面不带 `builtin:chat_tools` = 启动失败。
    ///
    /// 这条守卫防的是"删掉一行白名单，模型又开始自称没有联网工具"这类静默回归 ——
    /// 该缺陷已经发生过一次，而它没有任何运行期报错。
    #[test]
    fn validate_rejects_chat_profile_without_chat_tools() {
        let cat = PromptProfileCatalog::parse(
            r#"
[routes]
ask = "code"
auto = "code"
readonly = "code"
plan = "code"
debug = "code"
chat_surface = "chat"
[profiles.chat]
slots = ["role", "verbosity"]
contributors = ["builtin:role_chat", "builtin:visualizations_chat"]
[profiles.code]
slots = ["role", "verbosity"]
contributors = ["builtin:role_code", "builtin:visualizations"]
"#,
        )
        .unwrap();
        let err = cat
            .validate(&PromptSectionRegistry::with_builtins())
            .unwrap_err();
        assert!(
            matches!(err, ProfileCatalogError::ChatToolsMissing { ref profile } if profile == "chat"),
            "expected ChatToolsMissing(chat), got {err:?}"
        );
    }

    /// 内置 profile 目录本身必须过全部加载期校验（含 V11）。
    #[test]
    fn builtin_catalog_passes_validation() {
        let cat = PromptProfileCatalog::builtin().unwrap();
        cat.validate(&PromptSectionRegistry::with_builtins())
            .expect("builtin profiles must satisfy every load-time guard");
    }

    /// Section presence must be tested by **whole line**, not substring: other sections
    /// name this one (`# Communication`'s bullet says "owned by `**# Final answers**`"),
    /// so `contains("# Final answers")` stays true even after the section is removed.
    fn has_own_line(body: &str, heading: &str) -> bool {
        body.lines().any(|l| l.trim() == heading)
    }

    /// **V9**：开放 `mode` 槽却不白名单全部模式 = 启动失败。
    ///
    /// 这是"模式只有一份表示"在 profile 侧的落点：模式由 `approval_mode` 判定，
    /// 白名单一旦漏掉某个模式，那个模式的 Run 就会静默少一段 `# Mode:` 手册。
    #[test]
    fn validate_rejects_profile_allowing_mode_without_all_modes() {
        let cat = PromptProfileCatalog::parse(
            r#"
[routes]
ask = "p"
auto = "p"
readonly = "p"
plan = "p"
debug = "p"
chat_surface = "p"
[profiles.p]
slots = ["mode"]
contributors = ["builtin:mode_auto"]
"#,
        )
        .unwrap();
        let err = cat
            .validate(&PromptSectionRegistry::with_builtins())
            .unwrap_err();
        match err {
            ProfileCatalogError::ModeContributorMissing {
                profile,
                contributor,
                mode,
            } => {
                assert_eq!(profile, "p");
                assert_eq!(mode, "ask");
                assert_eq!(contributor, "builtin:mode_ask");
            }
            other => panic!("expected ModeContributorMissing, got {other:?}"),
        }
    }
}
