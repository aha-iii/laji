//! 端到端：临时 fixture → 回放模型 → 进程内 RunExecutor → 断言 → 报告。
//! 不依赖仓库内的 `eval/fixtures`，也不需要 cargo / python。

use std::path::Path;

use laji_core::ModelConfig;
use laji_eval::{
    load_fixtures, run_all, run_task, Comparison, ModelSource, RecordedChunk, ReplayRecord, Report,
    RunOptions, DEFAULT_TOKEN_REGRESSION_PERCENT,
};

fn write(path: &Path, content: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, content).unwrap();
}

fn record(chunks: Vec<RecordedChunk>) -> ReplayRecord {
    ReplayRecord {
        call: 0,
        digest: None,
        fingerprint: None,
        latency_ms: None,
        sleep_ms: None,
        chunks,
    }
}

fn tool_call(id: &str, name: &str, args: serde_json::Value) -> RecordedChunk {
    RecordedChunk::ToolCall {
        id: id.into(),
        name: name.into(),
        arguments: args,
    }
}

fn done() -> RecordedChunk {
    RecordedChunk::Done {
        input_tokens: 100,
        output_tokens: 10,
    }
}

/// 两个 fixture：一个写文件并用 `command` 校验，一个只读 explain。
fn make_fixtures(root: &Path) {
    let a = root.join("write-task");
    write(
        &a.join("task.toml"),
        "id = \"write-task\"\ntitle = \"write\"\nprompt = \"append DONE to notes.txt\"\ncategory = \"feature\"\ntags = [\"write\"]\ntimeout_s = 60\n",
    );
    write(
        &a.join("check.toml"),
        "output_contains = [\"appended\"]\nmax_tool_calls = 3\n[[file_contains]]\npath = \"notes.txt\"\ntext = \"DONE\"\n[[command]]\nrun = \"grep -q DONE notes.txt\"\n[[command]]\nrun = \"true\"\nrequires = \"no-such-binary-for-eval-test\"\n",
    );
    write(&a.join("workspace/notes.txt"), "start\n");
    laji_eval::save_replay(
        &a.join("replay/default.jsonl"),
        &[
            record(vec![
                tool_call(
                    "c1",
                    "builtin:read_file",
                    serde_json::json!({"path": "notes.txt"}),
                ),
                done(),
            ]),
            record(vec![
                tool_call(
                    "c2",
                    "builtin:apply_patch",
                    serde_json::json!({"path": "notes.txt", "hunks": [{"old": "start", "new": "start\nDONE"}]}),
                ),
                done(),
            ]),
            record(vec![
                RecordedChunk::Text {
                    text: "appended DONE to notes.txt".into(),
                },
                done(),
            ]),
        ],
    )
    .unwrap();

    let b = root.join("explain-task");
    write(
        &b.join("task.toml"),
        "id = \"explain-task\"\ntitle = \"explain\"\nprompt = \"what is in notes.txt\"\ncategory = \"explain\"\ntimeout_s = 60\n",
    );
    write(
        &b.join("check.toml"),
        "no_write = true\noutput_contains = [\"start\"]\n",
    );
    write(&b.join("workspace/notes.txt"), "start\n");
    laji_eval::save_replay(
        &b.join("replay/default.jsonl"),
        &[
            record(vec![
                tool_call(
                    "c1",
                    "builtin:read_file",
                    serde_json::json!({"path": "notes.txt"}),
                ),
                done(),
            ]),
            record(vec![
                RecordedChunk::Text {
                    text: "notes.txt contains the word start".into(),
                },
                done(),
            ]),
        ],
    )
    .unwrap();
}

fn options(tmp: &Path, seal: bool, strict: bool) -> RunOptions {
    RunOptions {
        model_source: ModelSource::Replay {
            slug: "default".into(),
            strict,
        },
        model: ModelConfig::direct("replay", "replay", ""),
        tmp_root: tmp.to_path_buf(),
        keep_workspaces: false,
        seal_replays: seal,
    }
}

#[tokio::test]
async fn replay_fixtures_run_end_to_end_and_seal_then_verify() {
    let tmp = tempfile::tempdir().unwrap();
    let fixtures_dir = tmp.path().join("fixtures");
    make_fixtures(&fixtures_dir);
    let fixtures = load_fixtures(&fixtures_dir).unwrap();
    assert_eq!(fixtures.len(), 2);

    // 首次：未封印，通过后写回指纹。
    let results = run_all(&fixtures, &options(tmp.path(), true, true), 2).await;
    let report = Report::build(results, "replay", "replay", &fixtures_dir);
    assert!(report.all_passed(), "{}", report.to_markdown(None));
    let write = report
        .results
        .iter()
        .find(|r| r.task_id == "write-task")
        .unwrap();
    assert_eq!(write.tool_calls, 2);
    assert_eq!(write.tool_failures, 0);
    assert_eq!(write.turns, 3);
    assert_eq!(write.tokens_in, 300);
    assert!(write.checks.iter().any(|c| c.skipped), "{:?}", write.checks);
    assert_eq!(report.skipped_checks, 1);
    assert_eq!(report.by_category.len(), 2);
    let sealed =
        laji_eval::load_replay(&fixtures_dir.join("write-task/replay/default.jsonl")).unwrap();
    assert!(sealed.iter().all(|r| r.digest.is_some()));
    let first = sealed[0].digest.as_ref().unwrap();
    let final_turn = sealed[2].digest.as_ref().unwrap();
    assert_eq!(final_turn.len(), 7, "{final_turn:?}");
    for pair in sealed.windows(2) {
        let previous = pair[0].digest.as_ref().unwrap();
        let next = pair[1].digest.as_ref().unwrap();
        assert_eq!(next[..previous.len()], previous[..]);
    }
    assert_eq!(final_turn[2], first[2], "dynamic context survives tool turns");
    assert!(final_turn[4].starts_with("tool:c1:"));
    assert!(final_turn[6].starts_with("tool:c2:"));

    // 严格回放：换临时目录仍能匹配请求指纹。
    let replay_root = tempfile::tempdir().unwrap();
    let results = run_all(&fixtures, &options(replay_root.path(), false, true), 1).await;
    assert!(results.iter().all(|r| r.passed), "{results:?}");

    // 隔离目录已清理。
    let leftovers: Vec<_> = std::fs::read_dir(tmp.path())
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(laji_eval::TMP_PREFIX)
        })
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");

    // 自身比对无回归；把一个任务改为失败 → 回归。
    let same = Comparison::compute(&report, &report, DEFAULT_TOKEN_REGRESSION_PERCENT);
    assert!(!same.is_regression());
    let mut worse = report.clone();
    worse.results[0].passed = false;
    let worse = Report::build(worse.results, "replay", "replay", &fixtures_dir);
    let cmp = Comparison::compute(&report, &worse, DEFAULT_TOKEN_REGRESSION_PERCENT);
    assert!(cmp.is_regression());
    assert_eq!(cmp.newly_failed.len(), 1);
}

#[tokio::test]
async fn changed_workspace_breaks_the_fingerprint_and_reports_position() {
    let tmp = tempfile::tempdir().unwrap();
    let fixtures_dir = tmp.path().join("fixtures");
    make_fixtures(&fixtures_dir);
    let fixtures = load_fixtures(&fixtures_dir).unwrap();
    let explain = fixtures
        .iter()
        .find(|f| f.task.id == "explain-task")
        .unwrap();
    let ok = run_task(explain, &options(tmp.path(), true, true)).await;
    assert!(ok.passed, "{ok:?}");

    // 工作区内容变了 → 第 2 次调用里 tool 结果首行不同 → 错配，且任务不通过。
    std::fs::write(explain.workspace_dir().join("notes.txt"), "changed\n").unwrap();
    let bad = run_task(explain, &options(tmp.path(), false, true)).await;
    assert!(!bad.passed);
    let err = bad.error.clone().unwrap_or_default();
    assert!(err.contains("replay mismatch at call 2"), "{err}");
    assert!(err.contains("message #4"), "{err}");
    assert!(err.contains("tool:c1:1|start"), "{err}");
    assert!(err.contains("tool:c1:1|changed"), "{err}");
}

#[tokio::test]
async fn replay_exhaustion_fails_the_task() {
    let tmp = tempfile::tempdir().unwrap();
    let fixtures_dir = tmp.path().join("fixtures");
    make_fixtures(&fixtures_dir);
    // 只保留第一条记录：第 2 次调用无录制。
    let path = fixtures_dir.join("explain-task/replay/default.jsonl");
    let recs = laji_eval::load_replay(&path).unwrap();
    laji_eval::save_replay(&path, &recs[..1]).unwrap();
    let fixtures = load_fixtures(&fixtures_dir).unwrap();
    let explain = fixtures
        .iter()
        .find(|f| f.task.id == "explain-task")
        .unwrap();
    let r = run_task(explain, &options(tmp.path(), false, true)).await;
    assert!(!r.passed);
    assert!(
        r.error
            .as_deref()
            .unwrap_or_default()
            .contains("replay exhausted"),
        "{r:?}"
    );
    assert_eq!(r.status.as_deref(), Some("failed"));
}

#[tokio::test]
async fn missing_replay_file_is_a_harness_error_not_a_panic() {
    let tmp = tempfile::tempdir().unwrap();
    let fixtures_dir = tmp.path().join("fixtures");
    make_fixtures(&fixtures_dir);
    let fixtures = load_fixtures(&fixtures_dir).unwrap();
    let mut opts = options(tmp.path(), false, true);
    opts.model_source = ModelSource::Replay {
        slug: "does-not-exist".into(),
        strict: true,
    };
    let r = run_task(&fixtures[0], &opts).await;
    assert!(!r.passed);
    assert!(
        r.error
            .as_deref()
            .unwrap_or_default()
            .contains("does-not-exist.jsonl"),
        "{r:?}"
    );
    assert!(r.status.is_none());
}
