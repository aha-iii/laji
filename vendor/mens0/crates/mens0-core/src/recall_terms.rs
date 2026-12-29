use std::collections::HashSet;

use mens0_contract::{EpisodeSearch, RecallCue};

use crate::tokenize;

// Narrow engineering synonyms. Use phrase matches so question particles and
// single CJK characters do not make unrelated memories eligible.
const EQUIVALENT_PHRASES: &[&[&str]] = &[
    &["生产环境", "线上环境", "线上日志", "production"],
    &[
        "第三方库",
        "第三方依赖",
        "依赖包",
        "包管理器",
        "dependencies",
        "package manager",
        "安装依赖",
        "依赖安装",
        "npm install",
        "pnpm install",
        "yarn install",
        "pip install",
        "pnpm 安装",
        "npm 安装",
        "yarn 安装",
        "pip 安装",
    ],
    &["安装包", "包体积", "安装体积", "bundle size"],
    &[
        "改表结构",
        "表结构变更",
        "改数据库结构",
        "数据库结构变更",
        "数据库迁移",
        "schema migration",
    ],
    &["加列", "新增列", "新增字段", "加字段", "add column"],
    &["认证", "身份验证", "鉴权", "authentication"],
    &["凭据", "认证令牌", "bearer token", "credentials"],
    &["存库", "入库", "存数据库", "数据库里"],
    &["日期存储", "日期存库", "时间戳存", "存储时间戳"],
    &["站会", "例会", "团队同步", "固定同步", "standup"],
    &["静态资源", "图片资源", "静态文件", "static assets"],
    &["单元测试", "单测", "unit tests", "unit test"],
    &["集成测试", "integration tests", "integration test"],
    &["端到端测试", "end-to-end test", "e2e"],
    &[
        "协议定义",
        "协议文件",
        "proto",
        "protobuf",
        "protocol buffers",
    ],
    &[
        "提交代码",
        "提交前",
        "提交时",
        "pre-commit",
        "before committing",
        "commit 前",
    ],
    &["服务端", "后端", "backend", "back-end"],
];

// An ASCII alias must not match inside an unrelated identifier, e.g.
// "proto" in "prototype". Adjacent Chinese text is a valid boundary.
pub(crate) fn contains_phrase(text: &str, phrase: &str) -> bool {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    text.match_indices(phrase).any(|(i, _)| {
        !(phrase.starts_with(word) && text[..i].ends_with(word)
            || phrase.ends_with(word) && text[i + phrase.len()..].starts_with(word))
    })
}

/// A leading technical phrase can be the same subject in another language.
/// Preserve the explicit tool name in commands such as "pip install".
pub(crate) fn subject_alias(prompt: &str, subject: &str) -> Option<String> {
    EQUIVALENT_PHRASES
        .iter()
        .position(|phrases| {
            phrases.iter().any(|&phrase| {
                prompt.starts_with(phrase)
                    && phrase.starts_with(subject)
                    && !phrase.contains(' ')
                    && contains_phrase(prompt, phrase)
            })
        })
        .map(|i| format!("#{i}"))
}

pub(crate) fn lexical_terms(text: &str) -> Vec<String> {
    let mut terms = tokenize(text);
    let lower = text.to_ascii_lowercase();
    for (index, phrases) in EQUIVALENT_PHRASES.iter().enumerate() {
        if phrases.iter().any(|phrase| contains_phrase(&lower, phrase)) {
            terms.push(format!("#{index}"));
        }
    }
    terms
}

pub(crate) fn path_key(path: &str) -> String {
    let path = path.replace('\\', "/");
    path.trim_start_matches("./").to_owned()
}

/// Bare filenames can refer to several directories. A qualified query
/// must not fall back to another file with the same name.
pub(crate) fn path_matches(names: &HashSet<String>, path: &str) -> bool {
    names.contains(path)
        || path
            .rsplit_once('/')
            .is_some_and(|(_, name)| names.contains(name))
}

pub(crate) fn paths_in_text(text: &str) -> impl Iterator<Item = String> + '_ {
    crate::graph_index::path_tokens(text).map(path_key)
}

pub fn episode_search(cue: &RecallCue) -> EpisodeSearch {
    let lower = cue.user_prompt.to_ascii_lowercase();
    let mut terms = tokenize(&cue.user_prompt);
    for phrases in EQUIVALENT_PHRASES {
        if phrases.iter().any(|phrase| contains_phrase(&lower, phrase)) {
            terms.extend(phrases.iter().map(|phrase| phrase.to_string()));
        }
    }
    terms.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    terms.dedup();
    terms.truncate(64);

    let paths: HashSet<_> = cue.active_coverage.iter().map(|entry| path_key(&entry.path))
        .chain(paths_in_text(&cue.user_prompt))
        .collect();
    let mut paths: Vec<_> = paths.into_iter().collect();
    paths.sort();
    paths.truncate(64);

    let dates: Vec<_> = cue.user_prompt
        .split(|ch: char| !ch.is_ascii_digit() && ch != '-')
        .filter(|value| value.len() == 10)
        .filter_map(|value| chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").ok())
        .collect();
    let recorded_in = match dates.as_slice() {
        [date] => date.and_hms_opt(0, 0, 0).map(|at| {
            let start = at.and_utc().timestamp_millis();
            (start, start + 86_400_000)
        }),
        _ => None,
    };
    EpisodeSearch { terms, paths, recorded_in }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn english_aliases_respect_identifier_boundaries() {
        assert!(contains_phrase("变更 .proto 后", "proto"));
        assert!(contains_phrase("proto文件", "proto"));
        for (text, phrase) in [
            ("prototype", "proto"),
            ("schema_proto2", "proto"),
            ("reproduction", "production"),
            ("nonproduction_log", "production"),
            ("unittesting", "unit test"),
        ] {
            assert!(!contains_phrase(text, phrase), "{text}");
        }
    }

    #[test]
    fn equivalent_phrases_are_not_counted_twice() {
        let terms = lexical_terms("pnpm install 安装依赖");
        assert_eq!(terms.iter().filter(|term| term.starts_with('#')).count(), 1);
        let cue = RecallCue {
            workspace_id: "/w".into(),
            user_prompt: "production 和 .proto".into(),
            active_coverage: Vec::new(),
        };
        let search = episode_search(&cue);
        assert!(search.terms.iter().any(|t| t == "协议定义"));
        assert!(search.terms.iter().any(|t| t == "生产环境"));
    }
}
