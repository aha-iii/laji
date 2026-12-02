//! `check.toml` 断言的执行。输入是 Run 结束后的观测（[`RunObservation`]）与结果工作区。
//!
//! 每个断言独立求值并给出 `detail`，不会因为前一个失败而短路：报告需要完整的失败清单。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::task::{CheckSpec, ExpectStatus, Fixture};

/// 单条断言结果。`skipped = true` 时 `passed` 恒为 true，报告单独计数。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckResult {
    pub name: String,
    pub passed: bool,
    #[serde(default)]
    pub skipped: bool,
    pub detail: String,
}

impl CheckResult {
    fn ok(name: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            passed: true,
            skipped: false,
            detail: detail.into(),
        }
    }
    fn fail(name: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            passed: false,
            skipped: false,
            detail: detail.into(),
        }
    }
    fn skip(name: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            passed: true,
            skipped: true,
            detail: detail.into(),
        }
    }
}

/// 断言所需的 Run 观测值（由 runner 从事件流与 store 汇总）。
#[derive(Debug, Clone, Default)]
pub struct RunObservation {
    /// 最终 Run（Plan 模式为续接 Run）的终态；`None` = harness 超时或未能启动。
    pub status: Option<laji_core::RunStatus>,
    pub error_code: Option<String>,
    pub final_text: String,
    pub tool_calls: u32,
    pub tool_failures: u32,
    pub subagents: u32,
    pub files_changed_events: u32,
}

/// 目录内容指纹：相对路径 → sha256；`no_write` 用它比较 Run 前后工作区。
pub fn snapshot_tree(root: &Path) -> std::io::Result<BTreeMap<String, String>> {
    let mut out = BTreeMap::new();
    fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<String, String>) -> std::io::Result<()> {
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            let ty = entry.file_type()?;
            if ty.is_dir() {
                walk(root, &path, out)?;
            } else if ty.is_file() {
                let bytes = std::fs::read(&path)?;
                let hash: String = Sha256::digest(&bytes)
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect();
                let rel = laji_core::workspace::relative_to_workspace(root, &path);
                out.insert(rel, hash);
            }
        }
        Ok(())
    }
    walk(root, root, &mut out)?;
    Ok(out)
}

fn normalize(s: &str) -> String {
    s.replace("\r\n", "\n")
}

fn read_ws(ws: &Path, rel: &str) -> Result<String, String> {
    std::fs::read_to_string(ws.join(rel)).map_err(|e| format!("cannot read {rel}: {e}"))
}

/// 在 `PATH` 中查找可执行文件（`command.requires`）。
fn binary_available(name: &str) -> bool {
    let Some(paths) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&paths).any(|dir| {
        let candidate = dir.join(name);
        candidate.is_file()
    })
}

/// 运行全部断言。`before` 是 Run 开始前的工作区快照（`no_write` 需要）。
pub async fn run_checks(
    fixture: &Fixture,
    workspace: &Path,
    before: &BTreeMap<String, String>,
    obs: &RunObservation,
) -> Vec<CheckResult> {
    let spec: &CheckSpec = &fixture.check;
    let mut out = Vec::new();

    // 终态：所有 fixture 都隐含这一条。
    let want = spec.expect_status;
    let status_str = obs
        .status
        .map(|s| format!("{s:?}").to_lowercase())
        .unwrap_or_else(|| "none".into());
    let status_ok = matches!(
        (want, obs.status),
        (
            ExpectStatus::Completed,
            Some(laji_core::RunStatus::Completed)
        ) | (ExpectStatus::Failed, Some(laji_core::RunStatus::Failed))
            | (
                ExpectStatus::Cancelled,
                Some(laji_core::RunStatus::Cancelled)
            )
    );
    let mut detail = format!("expected {}, got {status_str}", want.as_str());
    if let Some(code) = &obs.error_code {
        detail.push_str(&format!(" (error {code})"));
    }
    out.push(if status_ok {
        CheckResult::ok("status", detail)
    } else {
        CheckResult::fail("status", detail)
    });

    if let Some(code) = &spec.error_code {
        let got = obs.error_code.clone().unwrap_or_else(|| "none".into());
        out.push(if &got == code {
            CheckResult::ok("error_code", code.to_string())
        } else {
            CheckResult::fail("error_code", format!("expected {code}, got {got}"))
        });
    }

    if spec.no_write {
        let after = snapshot_tree(workspace);
        out.push(match after {
            Ok(after) if &after == before && obs.files_changed_events == 0 => {
                CheckResult::ok("no_write", "workspace unchanged, no FilesChanged events")
            }
            Ok(after) => {
                let mut changed: Vec<String> = after
                    .iter()
                    .filter(|(k, v)| before.get(*k) != Some(*v))
                    .map(|(k, _)| k.clone())
                    .collect();
                changed.extend(before.keys().filter(|k| !after.contains_key(*k)).cloned());
                CheckResult::fail(
                    "no_write",
                    format!(
                        "{} FilesChanged event(s); changed paths: {}",
                        obs.files_changed_events,
                        if changed.is_empty() {
                            "-".to_string()
                        } else {
                            changed.join(", ")
                        }
                    ),
                )
            }
            Err(e) => CheckResult::fail("no_write", format!("cannot snapshot workspace: {e}")),
        });
    }

    if let Some(max) = spec.max_tool_calls {
        out.push(if obs.tool_calls <= max {
            CheckResult::ok("max_tool_calls", format!("{} <= {max}", obs.tool_calls))
        } else {
            CheckResult::fail("max_tool_calls", format!("{} > {max}", obs.tool_calls))
        });
    }

    if let Some(n) = spec.tool_failures {
        out.push(if obs.tool_failures == n {
            CheckResult::ok("tool_failures", format!("{n}"))
        } else {
            CheckResult::fail(
                "tool_failures",
                format!("expected {n}, got {}", obs.tool_failures),
            )
        });
    }

    if let Some(n) = spec.subagents {
        out.push(if obs.subagents == n {
            CheckResult::ok("subagents", format!("{n}"))
        } else {
            CheckResult::fail("subagents", format!("expected {n}, got {}", obs.subagents))
        });
    }

    for needle in &spec.output_contains {
        let name = format!("output_contains[{}]", truncate(needle));
        out.push(if obs.final_text.contains(needle) {
            CheckResult::ok(name, "found")
        } else {
            CheckResult::fail(
                name,
                format!("missing in final text ({} chars)", obs.final_text.len()),
            )
        });
    }
    if !spec.output_contains_any.is_empty() {
        let hit = spec
            .output_contains_any
            .iter()
            .find(|n| obs.final_text.contains(n.as_str()));
        out.push(match hit {
            Some(h) => CheckResult::ok("output_contains_any", format!("found `{}`", truncate(h))),
            None => CheckResult::fail(
                "output_contains_any",
                format!("none of {:?} in final text", spec.output_contains_any),
            ),
        });
    }

    for fe in &spec.file_equals {
        let name = format!("file_equals[{}]", fe.path);
        let expected = match (&fe.expected_file, &fe.content) {
            (Some(p), _) => {
                let path: PathBuf = fixture.dir.join(p);
                std::fs::read_to_string(&path)
                    .map_err(|e| format!("cannot read expected {}: {e}", path.display()))
            }
            (None, Some(c)) => Ok(c.clone()),
            (None, None) => Err("no expected content".to_string()),
        };
        out.push(match (expected, read_ws(workspace, &fe.path)) {
            (Ok(exp), Ok(act)) => {
                let (e, a) = if fe.normalize_newlines {
                    (normalize(&exp), normalize(&act))
                } else {
                    (exp, act)
                };
                if e == a {
                    CheckResult::ok(name, "identical")
                } else {
                    CheckResult::fail(name, first_diff(&e, &a))
                }
            }
            (Err(e), _) | (_, Err(e)) => CheckResult::fail(name, e),
        });
    }

    for fc in &spec.file_contains {
        let name = format!("file_contains[{}]", fc.path);
        out.push(match read_ws(workspace, &fc.path) {
            Ok(text) if text.contains(&fc.text) => CheckResult::ok(name, "found"),
            Ok(_) => CheckResult::fail(name, format!("`{}` not found", truncate(&fc.text))),
            Err(e) => CheckResult::fail(name, e),
        });
    }

    for fc in &spec.file_not_contains {
        let name = format!("file_not_contains[{}]", fc.path);
        out.push(match read_ws(workspace, &fc.path) {
            Ok(text) if text.contains(&fc.text) => {
                CheckResult::fail(name, format!("`{}` still present", truncate(&fc.text)))
            }
            Ok(_) => CheckResult::ok(name, "absent"),
            Err(e) => CheckResult::fail(name, e),
        });
    }

    for fr in &spec.file_matches_regex {
        let name = format!("file_matches_regex[{}]", fr.path);
        out.push(
            match (regex::Regex::new(&fr.regex), read_ws(workspace, &fr.path)) {
                (Ok(re), Ok(text)) if re.is_match(&text) => CheckResult::ok(name, "matched"),
                (Ok(_), Ok(_)) => CheckResult::fail(name, format!("`{}` did not match", fr.regex)),
                (Err(e), _) => CheckResult::fail(name, format!("invalid regex: {e}")),
                (_, Err(e)) => CheckResult::fail(name, e),
            },
        );
    }

    for fa in &spec.file_absent {
        let name = format!("file_absent[{}]", fa.path);
        out.push(if workspace.join(&fa.path).exists() {
            CheckResult::fail(name, "path still exists")
        } else {
            CheckResult::ok(name, "absent")
        });
    }

    for cmd in &spec.command {
        let name = format!("command[{}]", truncate(&cmd.run));
        if let Some(bin) = &cmd.requires {
            if !binary_available(bin) {
                out.push(CheckResult::skip(
                    name,
                    format!("`{bin}` not found in PATH"),
                ));
                continue;
            }
        }
        let cwd = match &cmd.cwd {
            Some(c) => workspace.join(c),
            None => workspace.to_path_buf(),
        };
        out.push(run_command(&name, &cmd.run, &cwd, Duration::from_secs(cmd.timeout_s)).await);
    }

    out
}

/// `sh -c <run>`，stdin 关闭，超时 kill。输出尾部进入 detail 便于定位失败。
async fn run_command(name: &str, run: &str, cwd: &Path, timeout: Duration) -> CheckResult {
    let mut cmd = tokio::process::Command::new("sh");
    cmd.arg("-c")
        .arg(run)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .env("CI", "1")
        .env("NO_COLOR", "1")
        .env("TERM", "dumb");
    match tokio::time::timeout(timeout, cmd.output()).await {
        Ok(Ok(o)) => {
            let code = o.status.code().unwrap_or(-1);
            let tail = tail_lines(
                &format!(
                    "{}{}",
                    String::from_utf8_lossy(&o.stdout),
                    String::from_utf8_lossy(&o.stderr)
                ),
                DETAIL_TAIL_LINES,
            );
            if o.status.success() {
                CheckResult::ok(name, format!("exit 0; {tail}"))
            } else {
                CheckResult::fail(name, format!("exit {code}; {tail}"))
            }
        }
        Ok(Err(e)) => CheckResult::fail(name, format!("cannot start sh: {e}")),
        Err(_) => CheckResult::fail(name, format!("timed out after {}s", timeout.as_secs())),
    }
}

/// detail 里保留的命令输出行数。
const DETAIL_TAIL_LINES: usize = 6;
/// 断言名里内嵌文本的截断长度。
const NAME_TRUNCATE_CHARS: usize = 40;

fn tail_lines(s: &str, n: usize) -> String {
    let lines: Vec<&str> = s.lines().filter(|l| !l.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(n);
    lines[start..].join(" | ")
}

fn truncate(s: &str) -> String {
    let mut t: String = s.chars().take(NAME_TRUNCATE_CHARS).collect();
    if s.chars().count() > NAME_TRUNCATE_CHARS {
        t.push('…');
    }
    t.replace('\n', "⏎")
}

fn first_diff(expected: &str, actual: &str) -> String {
    for (i, (e, a)) in expected.lines().zip(actual.lines()).enumerate() {
        if e != a {
            return format!(
                "line {}: expected `{}`, got `{}`",
                i + 1,
                truncate(e),
                truncate(a)
            );
        }
    }
    format!(
        "line counts differ: expected {}, got {}",
        expected.lines().count(),
        actual.lines().count()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::task::{
        CommandCheck, FileAbsentCheck, FileContainsCheck, FileEqualsCheck, FileRegexCheck, TaskSpec,
    };
    use laji_core::RunStatus;

    fn fixture(tmp: &Path, check: CheckSpec) -> Fixture {
        std::fs::create_dir_all(tmp.join("workspace")).unwrap();
        Fixture {
            dir: tmp.to_path_buf(),
            task: TaskSpec {
                id: "t".into(),
                title: "t".into(),
                prompt: "p".into(),
                category: crate::task::Category::Bugfix,
                approval_mode: Default::default(),
                budget: Default::default(),
                timeout_s: 10,
                tags: vec![],
                attach_files: vec![],
                context: Default::default(),
            },
            check,
        }
    }

    #[tokio::test]
    async fn file_and_output_checks() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("a.txt"), "hello\nworld\n").unwrap();
        std::fs::write(tmp.path().join("exp.txt"), "hello\r\nworld\r\n").unwrap();
        let fx = fixture(
            tmp.path(),
            CheckSpec {
                output_contains: vec!["done".into()],
                file_equals: vec![FileEqualsCheck {
                    path: "a.txt".into(),
                    expected_file: Some("exp.txt".into()),
                    content: None,
                    normalize_newlines: true,
                }],
                file_contains: vec![FileContainsCheck {
                    path: "a.txt".into(),
                    text: "world".into(),
                }],
                file_matches_regex: vec![FileRegexCheck {
                    path: "a.txt".into(),
                    regex: "(?m)^hello$".into(),
                }],
                file_absent: vec![FileAbsentCheck {
                    path: "gone.txt".into(),
                }],
                command: vec![
                    CommandCheck {
                        run: "grep -q hello a.txt".into(),
                        cwd: None,
                        timeout_s: 10,
                        requires: None,
                    },
                    CommandCheck {
                        run: "exit 3".into(),
                        cwd: None,
                        timeout_s: 10,
                        requires: None,
                    },
                    CommandCheck {
                        run: "true".into(),
                        cwd: None,
                        timeout_s: 10,
                        requires: Some("definitely-not-a-binary-xyz".into()),
                    },
                ],
                ..CheckSpec::default()
            },
        );
        let before = snapshot_tree(&ws).unwrap();
        let obs = RunObservation {
            status: Some(RunStatus::Completed),
            final_text: "all done".into(),
            ..Default::default()
        };
        let results = run_checks(&fx, &ws, &before, &obs).await;
        let by_name = |prefix: &str| {
            results
                .iter()
                .find(|r| r.name.starts_with(prefix))
                .unwrap_or_else(|| panic!("{prefix} missing"))
        };
        assert!(by_name("status").passed);
        assert!(by_name("output_contains").passed);
        assert!(by_name("file_equals").passed);
        assert!(by_name("file_contains").passed);
        assert!(by_name("file_matches_regex").passed);
        assert!(by_name("file_absent").passed);
        assert!(by_name("command[grep").passed);
        let failed = by_name("command[exit 3");
        assert!(
            !failed.passed && failed.detail.starts_with("exit 3"),
            "{failed:?}"
        );
        let skipped = by_name("command[true");
        assert!(skipped.skipped && skipped.passed);
    }

    #[tokio::test]
    async fn no_write_detects_changes_and_status_mismatch_reports_error_code() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("a.txt"), "v1").unwrap();
        let before = snapshot_tree(&ws).unwrap();
        std::fs::write(ws.join("a.txt"), "v2").unwrap();
        let fx = fixture(
            tmp.path(),
            CheckSpec {
                no_write: true,
                expect_status: ExpectStatus::Failed,
                error_code: Some("budget_exceeded".into()),
                tool_failures: Some(1),
                max_tool_calls: Some(2),
                ..CheckSpec::default()
            },
        );
        let obs = RunObservation {
            status: Some(RunStatus::Completed),
            error_code: None,
            tool_calls: 3,
            tool_failures: 0,
            ..Default::default()
        };
        let results = run_checks(&fx, &ws, &before, &obs).await;
        assert!(results.iter().all(|r| !r.passed), "{results:?}");
        let nw = results.iter().find(|r| r.name == "no_write").unwrap();
        assert!(nw.detail.contains("a.txt"));
    }
}
