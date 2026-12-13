//! On-demand definition candidates for explicit symbol references.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::time::{timeout_at, Instant};

const MAX_SYMBOLS: usize = 8;
const MAX_LOCATIONS: usize = 3;
pub(crate) const LOOKUP_BUDGET: Duration = Duration::from_millis(800);

pub(crate) type Locations = BTreeMap<String, BTreeSet<(String, u64)>>;

pub(crate) fn identifier(name: &str) -> Option<&str> {
    let leaf = name.rsplit([':', '.']).next()?;
    let leaf = leaf.strip_prefix("r#").unwrap_or(leaf);
    let mut chars = leaf.chars();
    let first = chars.next()?;
    ((first == '_' || first.is_alphabetic())
        && leaf.len() <= 128
        && chars.all(|c| c == '_' || c.is_alphanumeric()))
    .then_some(leaf)
}

pub(crate) async fn locate(workspace: &Path, names: &[String], budget: Duration) -> Locations {
    let mut locations = Locations::new();
    for name in names.iter().filter_map(|name| identifier(name)) {
        locations.entry(name.to_string()).or_default();
        if locations.len() == MAX_SYMBOLS {
            break;
        }
    }
    if locations.is_empty() {
        return locations;
    }
    let names = locations.keys().map(|name| regex::escape(name)).collect::<Vec<_>>();
    let pattern = format!(
        r"^\s*(?:(?:pub(?:\([^)]*\))?|export|default|declare|abstract|async|unsafe|static|final|public|private|protected|readonly)\s+)*(?:fn|func(?:\s+\([^)]*\))?|function|def|class|struct|enum|trait|interface|type|const|let|var|union|mod)\s+(?:r#)?(?P<symbol>{})\b",
        names.join("|")
    );
    let Ok(definition) = regex::Regex::new(&pattern) else {
        return locations;
    };

    let deadline = Instant::now() + budget.min(LOOKUP_BUDGET);
    let mut command = Command::new("rg");
    command
        .args(["--no-config", "--no-require-git", "--json", "--line-buffered"])
        .args(["--max-filesize", "1M", "--max-columns", "400", "--max-count", "32"])
        .args(["--glob", "!**/.laji/**"]);
    for glob in laji_core::SOURCE_SEARCH_EXCLUDED_GLOBS {
        command.args(["--glob", glob]);
    }
    let Ok(mut child) = command
        .arg("--regexp")
        .arg(&pattern)
        .args(["--", "."])
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
    else {
        return locations;
    };
    let Some(stdout) = child.stdout.take() else {
        return locations;
    };
    let mut lines = BufReader::new(stdout).lines();
    while Instant::now() < deadline {
        let Ok(Ok(Some(line))) = timeout_at(deadline, lines.next_line()).await else {
            break;
        };
        let Ok(event) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if event["type"] != "match" {
            continue;
        }
        let data = &event["data"];
        let Some((path, text, number)) = data["path"]["text"]
            .as_str()
            .zip(data["lines"]["text"].as_str())
            .zip(data["line_number"].as_u64())
            .map(|((path, text), number)| (path, text, number))
        else {
            continue;
        };
        let Some(symbol) = definition.captures(text).and_then(|m| m.name("symbol")) else {
            continue;
        };
        let Some(matches) = locations.get_mut(symbol.as_str()) else {
            continue;
        };
        let path = path.trim_start_matches("./").trim_start_matches(".\\");
        if matches.len() < MAX_LOCATIONS && !path.contains(['`', '\n', '\r']) {
            matches.insert((path.to_string(), number));
        }
        if locations.values().all(|matches| matches.len() == MAX_LOCATIONS) {
            break;
        }
    }
    locations
}
