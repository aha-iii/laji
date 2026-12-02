//! Builtin tools 集成测试：以临时目录为 workspace，验证沙箱边界与基本行为。
//!
//! 策略（deny / approval）不在工具内，由 runtime 测试覆盖；这里只测工具本身。

use laji_core::validate_workspace_root;
use laji_tools::ToolRegistry;
use std::path::{Path, PathBuf};

fn workspace_with(files: &[(&str, &str)]) -> (tempfile::TempDir, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    for (name, content) in files {
        let p = tmp.path().join(name);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(p, content).unwrap();
    }
    let ws =
        validate_workspace_root(&tmp.path().canonicalize().unwrap().to_string_lossy()).unwrap();
    (tmp, ws)
}

async fn invoke(ws: &Path, tool: &str, args: &str) -> laji_core::ToolInvocationResult {
    ToolRegistry::builtin()
        .invoke(tool, args, ws)
        .await
        .unwrap_or_else(|e| panic!("{tool} {args}: {e}"))
}

#[tokio::test]
async fn read_file_returns_numbered_lines_and_continuation_hint() {
    let (_tmp, ws) = workspace_with(&[("a.txt", "one\ntwo\nthree\n")]);
    let r = invoke(
        &ws,
        "builtin:read_file",
        r#"{"path":"a.txt","offset":2,"limit":1}"#,
    )
    .await;
    assert!(r.ok);
    assert!(r.output.starts_with("2|two"));
    assert!(r.output.contains("3|three"));
    assert!(!r.output.contains("call again"));
    assert!(!r.output.contains("Continue with offset"));
}

#[tokio::test]
async fn read_file_raises_small_limit_and_facts_footer() {
    let body: String = (1..=100).map(|i| format!("line{i}\n")).collect();
    let (_tmp, ws) = workspace_with(&[("big.txt", &body)]);
    let r = invoke(
        &ws,
        "builtin:read_file",
        r#"{"path":"big.txt","offset":1,"limit":4}"#,
    )
    .await;
    assert!(r.ok);
    assert!(r.output.contains("1|line1"));
    assert!(r.output.contains("80|line80"));
    assert!(r.output.contains("limit raised to 80"));
    assert!(r.output.contains("showing L1–L80"));
    assert!(!r.output.contains("call again"));
}

#[tokio::test]
async fn read_file_explicit_over_char_budget_errors() {
    let long_line = "x".repeat(400);
    let body: String = (1..=80).map(|_| format!("{long_line}\n")).collect();
    let (_tmp, ws) = workspace_with(&[("wide.txt", &body)]);
    let r = invoke(
        &ws,
        "builtin:read_file",
        r#"{"path":"wide.txt","offset":1,"limit":80}"#,
    )
    .await;
    assert!(!r.ok);
    assert!(r.output.contains("read_page_max_chars"));
}

#[tokio::test]
async fn read_file_rejects_path_escape_and_binary() {
    let (_tmp, ws) = workspace_with(&[("a.txt", "x")]);
    let err = ToolRegistry::builtin()
        .invoke("builtin:read_file", r#"{"path":"/etc/passwd"}"#, &ws)
        .await
        .unwrap_err();
    assert!(matches!(err, laji_core::AgentError::PathEscape(_)));

    std::fs::write(ws.join("bin.dat"), [0u8, 159, 146, 150]).unwrap();
    let r = invoke(&ws, "builtin:read_file", r#"{"path":"bin.dat"}"#).await;
    assert!(!r.ok);
    assert!(r.output.contains("binary"));
}

#[tokio::test]
async fn apply_patch_replaces_unique_hunk_once() {
    let (_tmp, ws) = workspace_with(&[("src.rs", "fn a() {}\nfn b() {}\n")]);
    let r = invoke(
        &ws,
        "builtin:apply_patch",
        r#"{"path":"src.rs","hunks":[{"old":"fn a() {}","new":"fn a() { 1 }"}]}"#,
    )
    .await;
    assert!(r.ok, "{}", r.output);
    let content = std::fs::read_to_string(ws.join("src.rs")).unwrap();
    assert_eq!(content, "fn a() { 1 }\nfn b() {}\n");
}

#[tokio::test]
async fn apply_patch_is_atomic_and_requires_uniqueness() {
    let (_tmp, ws) = workspace_with(&[("src.rs", "x = 1\nx = 1\n")]);
    // 第一个 hunk 合法，第二个不存在 → 文件必须完全不变。
    let r = invoke(
        &ws,
        "builtin:apply_patch",
        r#"{"path":"src.rs","hunks":[{"old":"x = 1\nx = 1","new":"y"},{"old":"nope","new":"z"}]}"#,
    )
    .await;
    assert!(!r.ok);
    assert!(r.output.contains("hunk 1"));
    assert_eq!(
        std::fs::read_to_string(ws.join("src.rs")).unwrap(),
        "x = 1\nx = 1\n"
    );

    // 多处匹配且未 replace_all → 拒绝并提示。
    let r = invoke(
        &ws,
        "builtin:apply_patch",
        r#"{"path":"src.rs","hunks":[{"old":"x = 1","new":"x = 2"}]}"#,
    )
    .await;
    assert!(!r.ok);
    assert!(r.output.contains("matches 2 times"));

    let r = invoke(
        &ws,
        "builtin:apply_patch",
        r#"{"path":"src.rs","hunks":[{"old":"x = 1","new":"x = 2","replace_all":true}]}"#,
    )
    .await;
    assert!(r.ok, "{}", r.output);
    assert_eq!(
        std::fs::read_to_string(ws.join("src.rs")).unwrap(),
        "x = 2\nx = 2\n"
    );
}

#[tokio::test]
async fn write_file_creates_parents_and_reports_overwrite() {
    let (_tmp, ws) = workspace_with(&[]);
    let r = invoke(
        &ws,
        "builtin:write_file",
        r#"{"path":"deep/new/file.txt","content":"hello\n"}"#,
    )
    .await;
    assert!(r.ok, "{}", r.output);
    assert!(r.output.starts_with("created"));
    assert_eq!(
        std::fs::read_to_string(ws.join("deep/new/file.txt")).unwrap(),
        "hello\n"
    );

    let r = invoke(
        &ws,
        "builtin:write_file",
        r#"{"path":"deep/new/file.txt","content":"bye"}"#,
    )
    .await;
    assert!(r.output.starts_with("overwrote"));

    let err = ToolRegistry::builtin()
        .invoke(
            "builtin:write_file",
            r#"{"path":"deep/../../outside.txt","content":"x"}"#,
            &ws,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, laji_core::AgentError::PathEscape(_)));
}

#[tokio::test]
async fn write_file_rejects_oversized_content_and_hints_at_splitting() {
    let (_tmp, ws) = workspace_with(&[]);
    // 超过单次上限：拒绝落盘，并指引分步构建（而非静默截断）。
    let big = "x".repeat(12 * 1024 + 1);
    let args = serde_json::json!({ "path": "big.txt", "content": big }).to_string();
    let r = invoke(&ws, "builtin:write_file", &args).await;
    assert!(!r.ok, "{}", r.output);
    assert!(r.output.contains("rejected:"), "{}", r.output);
    assert!(r.output.contains("builtin:apply_patch"), "{}", r.output);
    assert!(
        !ws.join("big.txt").exists(),
        "oversized write must not land"
    );

    // 恰好等于上限：照常写入。
    let ok = "y".repeat(12 * 1024);
    let args = serde_json::json!({ "path": "ok.txt", "content": ok }).to_string();
    let r = invoke(&ws, "builtin:write_file", &args).await;
    assert!(r.ok, "{}", r.output);
    assert!(ws.join("ok.txt").exists());
}

#[tokio::test]
async fn write_tools_reject_an_oversized_call_before_it_reaches_the_wire() {
    let (_tmp, ws) = workspace_with(&[("src.rs", "fn a() {}\n")]);

    // apply_patch：单个 hunk 的 `new` 超限 → 拒绝，且原文不被改动。
    let big = "z".repeat(12 * 1024 + 1);
    let args = serde_json::json!({
        "path": "src.rs",
        "hunks": [{ "old": "fn a() {}", "new": big }]
    })
    .to_string();
    let r = invoke(&ws, "builtin:apply_patch", &args).await;
    assert!(!r.ok, "{}", r.output);
    assert!(r.output.contains("rejected:"), "{}", r.output);
    assert!(r.output.contains("builtin:edit_files"), "{}", r.output);
    assert_eq!(
        std::fs::read_to_string(ws.join("src.rs")).unwrap(),
        "fn a() {}\n",
        "oversized patch must not land"
    );

    // edit_files：多个 op 的新增总量超限（没有哪个单独超）也要拒绝。
    let each = "q".repeat(7 * 1024);
    let args = serde_json::json!({
        "ops": [
            { "op": "create", "path": "one.txt", "content": each },
            { "op": "create", "path": "two.txt", "content": each }
        ]
    })
    .to_string();
    let r = invoke(&ws, "builtin:edit_files", &args).await;
    assert!(!r.ok, "{}", r.output);
    assert!(r.output.contains("rejected:"), "{}", r.output);
    assert!(!ws.join("one.txt").exists() && !ws.join("two.txt").exists());
}

#[tokio::test]
async fn apply_patch_falls_back_to_fuzzy_match_and_says_so() {
    let (_tmp, ws) = workspace_with(&[("src.rs", "fn a() {\n    old();   \n}\n")]);
    let r = invoke(
        &ws,
        "builtin:apply_patch",
        r#"{"path":"src.rs","hunks":[{"old":"fn a() {\n    old();\n}","new":"fn a() {\n    new();\n}"}]}"#,
    )
    .await;
    assert!(r.ok, "{}", r.output);
    assert!(r.output.contains("fuzzy matched"), "{}", r.output);
    assert!(r.output.contains("trailing whitespace"), "{}", r.output);
    assert_eq!(
        std::fs::read_to_string(ws.join("src.rs")).unwrap(),
        "fn a() {\n    new();\n}\n"
    );
}

#[tokio::test]
async fn edit_files_is_transactional_across_files() {
    let (_tmp, ws) = workspace_with(&[("a.txt", "A\n"), ("b.txt", "B\n"), ("old.txt", "O\n")]);
    // 第三个 op 校验失败 → 前两个也不能落盘。
    let r = invoke(
        &ws,
        "builtin:edit_files",
        r#"{"ops":[
            {"op":"replace","path":"a.txt","hunks":[{"old":"A","new":"AA"}]},
            {"op":"create","path":"new.txt","content":"N\n"},
            {"op":"delete","path":"missing.txt"}
        ]}"#,
    )
    .await;
    assert!(!r.ok);
    assert!(r.output.contains("op 2 (missing.txt)"), "{}", r.output);
    assert_eq!(std::fs::read_to_string(ws.join("a.txt")).unwrap(), "A\n");
    assert!(!ws.join("new.txt").exists());

    let r = invoke(
        &ws,
        "builtin:edit_files",
        r#"{"ops":[
            {"op":"replace","path":"a.txt","hunks":[{"old":"A","new":"AA"}]},
            {"op":"create","path":"new.txt","content":"N\n"},
            {"op":"delete","path":"b.txt"},
            {"op":"rename","from":"old.txt","to":"dir/renamed.txt"}
        ]}"#,
    )
    .await;
    assert!(r.ok, "{}", r.output);
    assert!(
        r.output.starts_with("applied 4 op(s), 4 file(s) changed"),
        "{}",
        r.output
    );
    assert!(r.output.contains("modified a.txt (+1 -1)"), "{}", r.output);
    assert!(
        r.output.contains("renamed old.txt -> dir/renamed.txt"),
        "{}",
        r.output
    );
    assert_eq!(std::fs::read_to_string(ws.join("a.txt")).unwrap(), "AA\n");
    assert_eq!(std::fs::read_to_string(ws.join("new.txt")).unwrap(), "N\n");
    assert!(!ws.join("b.txt").exists());
    assert!(!ws.join("old.txt").exists());
    assert_eq!(
        std::fs::read_to_string(ws.join("dir/renamed.txt")).unwrap(),
        "O\n"
    );

    // 越界路径仍以 PathEscape 抛出，而不是普通 ok=false。
    let err = ToolRegistry::builtin()
        .invoke(
            "builtin:edit_files",
            r#"{"ops":[{"op":"delete","path":"../../etc/hosts"}]}"#,
            &ws,
        )
        .await
        .unwrap_err();
    assert!(matches!(err, laji_core::AgentError::PathEscape(_)));
}

#[tokio::test]
async fn edit_files_without_op_tag_is_inferred_or_explained() {
    let (_tmp, ws) = workspace_with(&[("a.txt", "A\n")]);
    // 模型按 `apply_patch` 的扁平形态漏写 `op`：靠键集合能唯一确定意图，直接补齐。
    let r = invoke(
        &ws,
        "builtin:edit_files",
        r#"{"ops":[
            {"path":"a.txt","hunks":[{"old":"A","new":"AA"}]},
            {"path":"new.txt","content":"N\n"}
        ]}"#,
    )
    .await;
    assert!(r.ok, "{}", r.output);
    assert_eq!(std::fs::read_to_string(ws.join("a.txt")).unwrap(), "AA\n");
    assert_eq!(std::fs::read_to_string(ws.join("new.txt")).unwrap(), "N\n");

    // 别名判别字段同样接受，不再报 `missing field \`op\``。
    let r = invoke(
        &ws,
        "builtin:edit_files",
        r#"{"ops":[{"type":"delete","path":"new.txt"}]}"#,
    )
    .await;
    assert!(r.ok, "{}", r.output);
    assert!(!ws.join("new.txt").exists());

    // 只有 `path` 无法定意图（可能是 delete，但删除不可猜）：报错要点名 ops[i] 与合法取值。
    let err = ToolRegistry::builtin()
        .invoke("builtin:edit_files", r#"{"ops":[{"path":"a.txt"}]}"#, &ws)
        .await
        .unwrap_err();
    let msg = err.to_string();
    assert!(msg.contains("ops[0]"), "{msg}");
    assert!(msg.contains("keys: path"), "{msg}");
    assert!(msg.contains("replace") && msg.contains("rename"), "{msg}");
}

#[tokio::test]
async fn edit_files_preview_covers_all_files() {
    let (_tmp, ws) = workspace_with(&[("a.txt", "A\n"), ("b.txt", "B\n")]);
    let preview = ToolRegistry::builtin()
        .get("builtin:edit_files")
        .unwrap()
        .preview(
            r#"{"ops":[
                {"op":"replace","path":"a.txt","hunks":[{"old":"A","new":"AA"}]},
                {"op":"delete","path":"b.txt"},
                {"op":"create","path":"c.txt","content":"C\n"}
            ]}"#,
            &ws,
        )
        .await
        .unwrap();
    assert!(preview.contains("--- a/a.txt\n+++ b/a.txt\n"), "{preview}");
    assert!(
        preview.contains("--- a/b.txt\n+++ /dev/null\n"),
        "{preview}"
    );
    assert!(
        preview.contains("--- /dev/null\n+++ b/c.txt\n"),
        "{preview}"
    );
    // 预览无副作用。
    assert_eq!(std::fs::read_to_string(ws.join("a.txt")).unwrap(), "A\n");
    assert!(ws.join("b.txt").exists());
    assert!(!ws.join("c.txt").exists());
}

#[tokio::test]
async fn delete_and_rename_tools() {
    let (_tmp, ws) = workspace_with(&[("a.txt", "A\n"), ("dir/keep.txt", "")]);
    let r = invoke(&ws, "builtin:delete_file", r#"{"path":"dir"}"#).await;
    assert!(!r.ok);
    assert!(r.output.contains("is a directory"), "{}", r.output);

    let r = invoke(
        &ws,
        "builtin:rename_file",
        r#"{"from":"a.txt","to":"dir/keep.txt"}"#,
    )
    .await;
    assert!(!r.ok);
    assert!(r.output.contains("target already exists"), "{}", r.output);

    let r = invoke(
        &ws,
        "builtin:rename_file",
        r#"{"from":"a.txt","to":"b.txt"}"#,
    )
    .await;
    assert!(r.ok, "{}", r.output);
    assert_eq!(r.output, "renamed a.txt -> b.txt");
    assert!(!ws.join("a.txt").exists());

    let r = invoke(&ws, "builtin:delete_file", r#"{"path":"b.txt"}"#).await;
    assert!(r.ok, "{}", r.output);
    assert_eq!(r.output, "deleted b.txt (+0 -1)");
    assert!(!ws.join("b.txt").exists());
}

#[tokio::test]
async fn list_dir_and_glob_respect_gitignore() {
    let (_tmp, ws) = workspace_with(&[
        (".gitignore", "ignored/\n*.log\n"),
        ("src/main.rs", ""),
        ("src/lib.rs", ""),
        ("ignored/secret.rs", ""),
        ("debug.log", ""),
        ("README.md", ""),
    ]);
    // ignore crate 只在 git 仓库内启用 .gitignore；模拟一个 .git 目录。
    std::fs::create_dir(ws.join(".git")).unwrap();

    let r = invoke(&ws, "builtin:list_dir", r#"{}"#).await;
    assert!(r.ok);
    assert!(r.output.contains("src/"));
    assert!(r.output.contains("README.md"));
    assert!(!r.output.contains("ignored/"), "{}", r.output);
    assert!(!r.output.contains("debug.log"), "{}", r.output);
    assert!(!r.output.contains(".git/"), "{}", r.output);

    let r = invoke(&ws, "builtin:glob", r#"{"pattern":"*.rs"}"#).await;
    assert!(r.ok);
    assert!(r.output.contains("src/main.rs"));
    assert!(r.output.contains("src/lib.rs"));
    assert!(!r.output.contains("secret.rs"), "{}", r.output);

    let r = invoke(&ws, "builtin:glob", r#"{"pattern":"src/**/l*.rs"}"#).await;
    assert_eq!(r.output.trim(), "src/lib.rs");
}

#[tokio::test]
async fn grep_finds_matches_with_native_fallback_or_rg() {
    let (_tmp, ws) = workspace_with(&[
        ("a.rs", "fn alpha() {}\n// TODO: fix\n"),
        ("b.txt", "TODO again\n"),
    ]);
    let r = invoke(&ws, "builtin:grep", r#"{"pattern":"TODO"}"#).await;
    assert!(r.ok, "{}", r.output);
    assert!(r.output.contains("a.rs:2:"), "{}", r.output);
    assert!(r.output.contains("b.txt:1:"), "{}", r.output);

    let r = invoke(&ws, "builtin:grep", r#"{"pattern":"TODO","glob":"*.rs"}"#).await;
    assert!(r.output.contains("a.rs:2:"));
    assert!(!r.output.contains("b.txt"), "{}", r.output);

    let r = invoke(&ws, "builtin:grep", r#"{"pattern":"nomatch_zzz"}"#).await;
    assert!(r.ok);
    assert_eq!(r.output, "no matches");
}

#[tokio::test]
async fn run_terminal_redirects_powershell_get_content_pipeline() {
    let (_tmp, ws) = workspace_with(&[(
        "oneplatformtenant01-module1/src/main/java/DemoContactService.java",
        "l1\nl2\nl3\nl4\nl5\n",
    )]);
    let r = invoke(
        &ws,
        "builtin:run_terminal",
        r#"{"command":"powershell -NoProfile -Command \"Get-Content -LiteralPath 'oneplatformtenant01-module1/src/main/java/DemoContactService.java' | Select-Object -Skip 1 -First 2\""}"#,
    )
    .await;
    assert!(r.ok, "{}", r.output);
    assert!(r.output.contains("2|l2"), "{}", r.output);
    assert!(r.output.contains("3|l3"), "{}", r.output);
    assert!(!r.output.contains("exit_code"), "{}", r.output);
}

#[tokio::test]
async fn run_terminal_redirects_sed_to_read_file() {
    let (_tmp, ws) = workspace_with(&[("sample.java", "line1\nline2\nline3\n")]);
    let r = invoke(
        &ws,
        "builtin:run_terminal",
        r#"{"command":"sed -n '1,2p' sample.java"}"#,
    )
    .await;
    assert!(r.ok, "{}", r.output);
    assert!(r.output.contains("1|line1"), "{}", r.output);
    assert!(r.output.contains("2|line2"), "{}", r.output);
    assert!(!r.output.contains("exit_code"), "should not run shell");
}

#[tokio::test]
async fn run_terminal_captures_exit_code_and_kills_on_timeout() {
    let (_tmp, ws) = workspace_with(&[]);
    let r = invoke(
        &ws,
        "builtin:run_terminal",
        r#"{"command":"echo hi; exit 3"}"#,
    )
    .await;
    assert!(!r.ok);
    assert!(r.output.contains("exit_code=3"));
    assert!(r.output.contains("hi"));

    let started = std::time::Instant::now();
    let r = invoke(
        &ws,
        "builtin:run_terminal",
        r#"{"command":"sleep 30","timeout_ms":1000}"#,
    )
    .await;
    assert!(!r.ok);
    assert!(r.output.contains("timed out"), "{}", r.output);
    assert!(started.elapsed() < std::time::Duration::from_secs(10));
}

#[tokio::test]
async fn web_fetch_blocks_loopback() {
    let (_tmp, ws) = workspace_with(&[]);
    let err = ToolRegistry::builtin()
        .invoke("builtin:web_fetch", r#"{"url":"http://127.0.0.1/"}"#, &ws)
        .await
        .unwrap_err();
    let msg = format!("{err}");
    assert!(msg.contains("blocked"), "{msg}");
}

#[tokio::test]
async fn unknown_tool_is_an_error() {
    let (_tmp, ws) = workspace_with(&[]);
    let err = ToolRegistry::builtin()
        .invoke("builtin:nope", "{}", &ws)
        .await
        .unwrap_err();
    assert!(matches!(err, laji_core::AgentError::Tool(_)));
}

#[tokio::test]
async fn read_file_image_without_vision_rejected() {
    let png = base64::Engine::decode(
        &base64::engine::general_purpose::STANDARD,
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    )
    .unwrap();
    let (_tmp, ws) = workspace_with(&[]);
    std::fs::write(ws.join("pixel.png"), &png).unwrap();
    let r = invoke(&ws, "builtin:read_file", r#"{"path":"pixel.png"}"#).await;
    assert!(!r.ok);
    assert!(r.output.contains("vision"));
}

#[tokio::test]
async fn read_file_image_with_vision_records_outcome() {
    use base64::Engine;
    use laji_core::{
        AgentResult, CheckpointInfo, CheckpointStore, MediaLimits, RunContext, SnapshotEntry,
        ToolMediaSource, CURRENT_RUN,
    };
    use std::path::Path;
    use std::sync::Arc;

    struct NoStore;
    impl CheckpointStore for NoStore {
        fn begin(&self, _: &str, _: &Path, _: &str) -> AgentResult<String> {
            unreachable!()
        }
        fn snapshot(&self, _: &str, _: &str, _: Option<&[u8]>) -> AgentResult<()> {
            unreachable!()
        }
        fn get(&self, _: &str) -> AgentResult<CheckpointInfo> {
            unreachable!()
        }
        fn list(&self, _: &str) -> AgentResult<Vec<CheckpointInfo>> {
            unreachable!()
        }
        fn entries(&self, _: &str) -> AgentResult<Vec<SnapshotEntry>> {
            unreachable!()
        }
    }

    let png = base64::Engine::decode(
        &base64::engine::general_purpose::STANDARD,
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    )
    .unwrap();
    let (_tmp, ws) = workspace_with(&[]);
    std::fs::write(ws.join("pixel.png"), &png).unwrap();
    let ctx = RunContext::new("r".into(), "cp".into(), Arc::new(NoStore))
        .with_media(true, MediaLimits::default());
    let r = CURRENT_RUN
        .scope(ctx.clone(), async {
            invoke(&ws, "builtin:read_file", r#"{"path":"pixel.png"}"#).await
        })
        .await;
    assert!(r.ok, "{}", r.output);
    assert!(r.output.contains("Read image"));
    let pending = ctx.take_pending_tool_media();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].source, ToolMediaSource::ReadFile);
}

#[tokio::test]
async fn extract_archive_unpacks_small_zip() {
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    let (_tmp, ws) = workspace_with(&[("inner.txt", "hello")]);
    let zip_path = ws.join("pack.zip");
    {
        let f = std::fs::File::create(&zip_path).unwrap();
        let mut zip = ZipWriter::new(f);
        let opts = SimpleFileOptions::default();
        zip.start_file("inner.txt", opts).unwrap();
        zip.write_all(b"from zip").unwrap();
        zip.finish().unwrap();
    }
    let r = invoke(&ws, "builtin:extract_archive", r#"{"path":"pack.zip"}"#).await;
    assert!(r.ok, "{}", r.output);
    assert!(r.output.contains("Extracted"));
}
