use std::collections::HashSet;

use mens0_contract::{EntityKind, EpisodeSearch, RecallCue};

use crate::{entities_from_text, tokenize};

// Narrow engineering synonyms. Use phrase matches so question particles and
// single CJK characters do not make unrelated memories eligible.
const EQUIVALENT_PHRASES: &[&[&str]] = &[
    &["生产环境", "线上环境", "线上日志", "production"],
    &["第三方库", "第三方依赖", "依赖包", "dependencies"],
    &["安装依赖", "依赖安装", "pnpm 安装", "npm install", "依赖包"],
    &["安装包", "包体积", "安装体积", "bundle size"],
    &["改表结构", "表结构变更", "改数据库结构", "schema migration"],
    &["加列", "新增列", "新增字段", "加字段", "add column"],
    &["认证", "身份验证", "鉴权", "authentication"],
    &["凭据", "认证令牌", "bearer token", "credentials"],
    &["存库", "入库", "存数据库", "数据库里"],
    &["日期存储", "日期存库", "时间戳存", "存储时间戳"],
    &["站会", "例会", "团队同步", "固定同步", "standup"],
    &["静态资源", "图片资源", "静态文件", "static assets"],
];

pub(crate) fn lexical_terms(text: &str) -> Vec<String> {
    let mut terms = tokenize(text);
    let lower = text.to_ascii_lowercase();
    for (index, phrases) in EQUIVALENT_PHRASES.iter().enumerate() {
        if phrases.iter().any(|phrase| lower.contains(*phrase)) {
            terms.push(format!("#{index}"));
        }
    }
    terms
}

pub(crate) fn path_key(path: &str) -> String {
    let path = path.replace('\\', "/");
    path.trim_start_matches("./").to_owned()
}

pub(crate) fn paths_in_text(text: &str) -> impl Iterator<Item = String> {
    entities_from_text(text).into_iter()
        .filter(|entity| entity.kind == EntityKind::Path)
        .map(|entity| path_key(&entity.label))
}

pub fn episode_search(cue: &RecallCue) -> EpisodeSearch {
    let lower = cue.user_prompt.to_ascii_lowercase();
    let mut terms = tokenize(&cue.user_prompt);
    for phrases in EQUIVALENT_PHRASES {
        if phrases.iter().any(|phrase| lower.contains(*phrase)) {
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
