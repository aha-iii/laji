use laji_core::MemorySection;
use laji_core::{MemorySource, MemoryStore, MemoryWriteOutcome, MemoryWriteRequest};
use laji_mens0::Mens0MemoryStore;

fn req(workspace: &str, content: &str, confirm: bool) -> MemoryWriteRequest {
    MemoryWriteRequest {
        workspace_id: workspace.to_string(),
        content: content.to_string(),
        source: MemorySource::UserConfirmed,
        confidence: None,
        tool_name: Some("builtin:remember".into()),
        tool_call_id: None,
        user_confirmed_inferred: confirm,
    }
}

/// 复现并钉住 mens0 的「相似 scope 挂起」契约：相似的第二条**不落库**，只有 supersede 能解开。
///
/// 现场（2026-10-08）：用户用 `builtin:remember` 记「本项目跑 Java 测试必须走 WSL」，
/// 与已有的 Rust 那条被判为相似 scope，进 `belief_defer_queue` 等裁决，带不带 `confirm` 都一样；
/// 而该队列在本仓无消费端，条目就永久丢在那里。supersede 可显式替换对应条目。
#[test]
fn similar_scope_defers_and_supersede_resolves_it() {
    let tmp = tempfile::tempdir().unwrap();
    let store =
        Mens0MemoryStore::open(&tmp.path().join("m.db"), &MemorySection::default()).unwrap();
    let ws = r"D:\workspace\waf\Nerve-agent\Laji";

    let first = store
        .write(&req(
            ws,
            "本项目跑 Rust 测试必须走 WSL 并且加 -j 2，否则会 OOM",
            true,
        ))
        .unwrap();
    let first_id = match &first {
        MemoryWriteOutcome::Appended { id } => id.clone(),
        other => panic!("首条应落库，实际 {other:?}"),
    };

    // `confirm` 不是解药：true / false 都挂起（实测，见 `convert.rs` 的 Deferred 映射）。
    for confirm in [true, false] {
        let similar = store
            .write(&req(ws, "本项目跑 Java 测试必须走 WSL", confirm))
            .unwrap();
        assert!(
            !matches!(similar, MemoryWriteOutcome::Appended { .. }),
            "相似 scope 的条目不应直接落库（confirm={confirm}），实际 {similar:?}"
        );
    }

    // 显式更正由用户指定目标，成功后新条目应可召回且保留链。
    let superseded = store
        .supersede(
            &first_id,
            &req(ws, "本项目跑 Rust 和 Java 测试都必须走 WSL", true),
        )
        .unwrap();
    assert!(
        matches!(superseded, MemoryWriteOutcome::Appended { .. }),
        "supersede 应能解开挂起，实际 {superseded:?}"
    );
    let MemoryWriteOutcome::Appended { id } = superseded else { unreachable!() };
    assert_eq!(store.get(&id).unwrap().unwrap().supersedes.as_deref(), Some(first_id.as_str()));
    assert!(store.get(&first_id).unwrap().is_none());
    let recalled = store
        .recall_for_workspace(ws, "java test wsl", 5, 0.0)
        .unwrap();
    assert!(!recalled.is_empty(), "新条目应可召回");
}

/// 裁决是**按 scope（workspace 键）**判的：逐字相同的内容换命名空间后不被既有项目条目拦下。
#[test]
fn arbitration_is_scoped_to_one_namespace() {
    let tmp = tempfile::tempdir().unwrap();
    let store =
        Mens0MemoryStore::open(&tmp.path().join("m.db"), &MemorySection::default()).unwrap();
    let project = r"D:\workspace\waf\Nerve-agent\Laji";
    let text = "本项目跑 Rust 测试必须走 WSL 并且加 -j 2，否则会 OOM";

    let first = store.write(&req(project, text, true)).unwrap();
    assert!(
        matches!(first, MemoryWriteOutcome::Appended { .. }),
        "首条应直接落库，实际 {first:?}"
    );

    let global = store.write(&req("__global__", text, true)).unwrap();
    assert!(
        matches!(global, MemoryWriteOutcome::Appended { .. }),
        "跨命名空间应直接落库，实际 {global:?}"
    );

    // 同一 scope 内再写逐字相同的内容：去重（不挂起）。
    let again = store.write(&req(project, text, true)).unwrap();
    assert!(
        matches!(again, MemoryWriteOutcome::Duplicate { .. }),
        "逐字重复应去重，实际 {again:?}"
    );
}

/// 从 `.laji/memory.md` 导入走的是同一个 `write`，所以同样会被裁决：相似那条静默丢弃。
#[test]
fn markdown_import_goes_through_the_same_arbitration() {
    let tmp = tempfile::tempdir().unwrap();
    let store =
        Mens0MemoryStore::open(&tmp.path().join("m.db"), &MemorySection::default()).unwrap();
    let project = r"D:\workspace\waf\Nerve-agent\Laji";
    store
        .write(&req(
            project,
            "本项目跑 Rust 测试必须走 WSL 并且加 -j 2，否则会 OOM",
            true,
        ))
        .unwrap();

    let md = tmp.path().join("memory.md");
    std::fs::write(
        &md,
        "- [2026-10-08] 本项目跑 Java 测试必须走 WSL\n- [2026-10-08] 用户偏好：中文回答\n",
    )
    .unwrap();
    let imported = store.import_markdown_file(project, &md).unwrap();
    assert_eq!(imported, 1, "相似的那条应被裁决挡下，只有不相似的落库");
    let active = store.list_active(project).unwrap();
    assert!(
        active.iter().any(|e| e.content.contains("中文回答")),
        "不相似的那条应落库，实际 {active:?}"
    );
    assert!(
        !active.iter().any(|e| e.content.contains("Java")),
        "相似的那条不应落库，实际 {active:?}"
    );
}

#[test]
fn embedded_retain_recall() {
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("m.db");
    let store = Mens0MemoryStore::open(&db, &MemorySection::default()).expect("open");
    let ws = "/ws/embed".to_string();
    store
        .write(&MemoryWriteRequest {
            workspace_id: ws.clone(),
            content: "use WSL for cargo".into(),
            source: MemorySource::UserConfirmed,
            confidence: None,
            tool_name: None,
            tool_call_id: None,
            user_confirmed_inferred: false,
        })
        .unwrap();
    let recalled = store
        .recall_for_workspace(&ws, "cargo build", 5, 0.0)
        .unwrap();
    assert!(!recalled.is_empty());
}


#[test]
fn failed_correction_rolls_back_without_revoking_the_original() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("m.db");
    let store = Mens0MemoryStore::open(&path, &MemorySection::default()).unwrap();
    let MemoryWriteOutcome::Appended { id } = store.write(&req("ws", "original", true)).unwrap() else {
        panic!("original was not appended");
    };
    let conn = rusqlite::Connection::open(path).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER fail_correction_index BEFORE INSERT ON semantic_index
         BEGIN SELECT RAISE(ABORT, 'forced index write failure'); END;",
    ).unwrap();

    assert!(store.supersede(&id, &req("ws", "replacement", true)).is_err());
    assert_eq!(store.get(&id).unwrap().unwrap().content, "original");
    assert_eq!(store.list_active("ws").unwrap().len(), 1);
}


#[test]
fn markdown_export_cannot_restore_a_revoked_entry() {
    let tmp = tempfile::tempdir().unwrap();
    let store = Mens0MemoryStore::open(&tmp.path().join("m.db"), &MemorySection::default()).unwrap();
    let markdown = tmp.path().join("memory.md");
    std::fs::write(&markdown, "- [2026-12-14] old exported fact\n").unwrap();

    store.sync_workspace("ws", &markdown).unwrap();
    let active = store.list_active("ws").unwrap();
    assert_eq!(active.len(), 1);
    assert!(store.revoke(&active[0].id).unwrap());
    assert!(markdown.exists());

    store.sync_workspace("ws", &markdown).unwrap();
    assert!(store.list_active("ws").unwrap().is_empty());
    assert!(!markdown.exists());
}

#[test]
fn scoped_mutations_preserve_tool_provenance_and_other_workspaces() {
    use laji_core::ports::memory::DeferDecision;

    let tmp = tempfile::tempdir().unwrap();
    let store = Mens0MemoryStore::open(&tmp.path().join("m.db"), &MemorySection::default()).unwrap();
    let mut original = req("one", "release checks run with cargo", true);
    original.tool_name = Some("builtin:remember".into());
    original.tool_call_id = Some("remember-call".into());
    let MemoryWriteOutcome::Appended { id } = store.write(&original).unwrap() else {
        panic!("expected the initial memory to be active");
    };
    let entry = store.get(&id).unwrap().unwrap();
    assert_eq!(entry.tool_name, original.tool_name);
    assert_eq!(entry.tool_call_id, original.tool_call_id);
    assert!(!store.revoke_in_workspace("two", &id).unwrap());
    assert!(!store.get(&id).unwrap().unwrap().revoked);

    let mut pending = req("one", "release checks run with cargo and clippy", true);
    pending.tool_name = Some("builtin:remember".into());
    pending.tool_call_id = Some("queued-call".into());
    assert!(matches!(store.write(&pending).unwrap(), MemoryWriteOutcome::Deferred { .. }));
    assert!(matches!(store.write(&pending).unwrap(), MemoryWriteOutcome::Deferred { .. }));
    let queued = store.list_deferred("one").unwrap();
    assert_eq!(queued.len(), 1);
    assert!(!store.resolve_deferred_in_workspace("two", &queued[0].id, DeferDecision::Accept).unwrap());
    assert!(store.resolve_deferred_in_workspace("one", &queued[0].id, DeferDecision::Accept).unwrap());
    let mut active = store.list_active("one").unwrap();
    assert_eq!(active.len(), 1);
    let replacement = active.remove(0);
    assert_eq!(replacement.supersedes.as_deref(), Some(id.as_str()));
    assert_eq!(replacement.tool_call_id, pending.tool_call_id);
}
