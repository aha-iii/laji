//! 记忆生命周期场景矩阵：情景 / 程序性 / 隔离 / 全局命名空间 / 挂起裁决 /
//! 注入截断 / 迁移幂等 / 重启持久化 / LLM 仲裁回退。
//!
//! 这些场景此前没有专门用例——`brain_pipeline` 只覆盖了语义层的巩固与再巩固。

use std::sync::Arc;

use mens0_config::MemorySection;
use mens0_contract::{
    CommitSessionRequest, DeferResolution, MemorySource, RecallCue, RetainSemanticRequest,
    GLOBAL_WORKSPACE_ID,
};
use mens0_ports::{BeliefArbitrator, MemoryRepository};
use mens0_service::{HttpBeliefArbitrator, MemoryEngine};
use mens0_store::SqliteMemoryStore;

fn engine_in(dir: &tempfile::TempDir) -> MemoryEngine {
    let store = SqliteMemoryStore::open(&dir.path().join("m.db")).unwrap();
    let repo: Arc<dyn MemoryRepository> = Arc::new(store);
    MemoryEngine::new(repo, MemorySection::default())
}

fn temp_engine() -> (tempfile::TempDir, MemoryEngine) {
    let dir = tempfile::tempdir().unwrap();
    let engine = engine_in(&dir);
    (dir, engine)
}

fn cue(ws: &str, prompt: &str) -> RecallCue {
    RecallCue {
        workspace_id: ws.to_string(),
        user_prompt: prompt.to_string(),
        active_coverage: Vec::new(),
    }
}

fn retain(engine: &MemoryEngine, ws: &str, content: &str) {
    engine
        .retain_semantic(&RetainSemanticRequest {
            workspace_id: ws.to_string(),
            content: content.to_string(),
            source: MemorySource::UserConfirmed,
            confidence: None,
            user_confirmed_inferred: false,
            provenance: Default::default(),
        })
        .unwrap();
}

// --- 情景记忆 ---

#[test]
fn episodic_memory_reaches_recall() {
    let (_dir, engine) = temp_engine();
    let ws = "/ws/episode";
    engine
        .commit_session(&CommitSessionRequest {
            workspace_id: ws.to_string(),
            session_root_run_id: "run-1".into(),
            title: "wsl build fix".into(),
            narrative: "wsl build failed on gradle path separator".into(),
            coverage: Vec::new(),
            files_changed: vec!["build.gradle".into()],
            outcome_excerpt: "build green after wsl".into(),
            digest_line: None,
        })
        .unwrap();

    let plan = engine.recall(&cue(ws, "wsl build")).unwrap();
    assert!(
        !plan.episodes.is_empty(),
        "情景记忆必须能被召回，实际 plan={:?}",
        plan.episodes.len()
    );
    assert!(plan.episodes[0].title.contains("wsl"));
}

// --- 程序性记忆 ---

#[test]
fn procedural_hint_reaches_recall() {
    let (_dir, engine) = temp_engine();
    let ws = "/ws/procedural";
    engine
        .record_procedural(ws, "code-review", Some("run-9"), true, "ctx-1")
        .unwrap();

    let plan = engine.recall(&cue(ws, "review this patch")).unwrap();
    assert!(
        plan.skill_hints.iter().any(|h| h.skill_id == "code-review"),
        "程序性提示应随召回注入，实际：{:?}",
        plan.skill_hints
    );
}

// --- 命名空间隔离 ---

#[test]
fn workspace_isolation_blocks_cross_project_leak() {
    let (_dir, engine) = temp_engine();
    retain(&engine, "/ws/a", "use pnpm for frontend deps");
    retain(&engine, "/ws/b", "use cargo for rust deps");

    let plan_a = engine.recall(&cue("/ws/a", "use pnpm")).unwrap();
    let plan_b = engine.recall(&cue("/ws/b", "use pnpm")).unwrap();

    let contents = |p: &mens0_contract::RecallPlan| {
        p.semantic
            .iter()
            .map(|e| e.content.clone())
            .collect::<Vec<_>>()
    };
    assert!(contents(&plan_a).iter().any(|c| c.contains("pnpm")));
    assert!(
        !contents(&plan_b).iter().any(|c| c.contains("pnpm")),
        "A 项目的条目不能漏进 B 项目，实际：{:?}",
        contents(&plan_b)
    );
}

#[test]
fn global_namespace_is_visible_from_any_workspace() {
    let (_dir, engine) = temp_engine();
    retain(&engine, GLOBAL_WORKSPACE_ID, "always answer in chinese");

    let plan = engine
        .recall(&cue("/ws/anything", "answer in chinese"))
        .unwrap();
    assert!(
        plan.semantic.iter().any(|e| e.content.contains("chinese")),
        "全局记忆应对所有项目可见，实际：{:?}",
        plan.semantic.iter().map(|e| &e.content).collect::<Vec<_>>()
    );
}

// --- 挂起与裁决闭环 ---

#[test]
fn deferred_belief_accept_supersedes_the_conflicting_entry() {
    let (_dir, engine) = temp_engine();
    let ws = "/ws/defer";
    retain(&engine, ws, "frontend deps use npm");

    engine
        .repo
        .insert_belief_defer(
            "defer-1",
            ws,
            "frontend deps use pnpm",
            None,
            "similar scope",
            &Default::default(),
        )
        .unwrap();
    let open = engine.list_deferred_beliefs(ws).unwrap();
    assert_eq!(open.len(), 1, "挂起项必须可被 UI/CLI 看到");

    assert!(engine
        .resolve_deferred_belief("defer-1", DeferResolution::Accept)
        .unwrap());
    // 幂等：重复裁决不写第二条。
    assert!(!engine
        .resolve_deferred_belief("defer-1", DeferResolution::Accept)
        .unwrap());

    let active: Vec<String> = engine
        .repo
        .list_semantic_active(ws)
        .unwrap()
        .into_iter()
        .map(|e| e.content)
        .collect();
    assert!(
        active.iter().any(|c| c.contains("pnpm")),
        "接受后应写入新事实"
    );
    assert!(
        engine.list_deferred_beliefs(ws).unwrap().is_empty(),
        "裁决后不该继续挂着"
    );
}

// --- 注入格式化 ---

#[test]
fn inject_format_truncates_long_cjk_without_panicking() {
    let (_dir, engine) = temp_engine();
    let ws = "/ws/inject";
    let long = "在笔记本上运行集成测试必须先进 WSL，因为 Windows 下的 Gradle 会因路径分隔符报错。"
        .repeat(4);
    retain(&engine, ws, &long);

    let plan = engine.recall(&cue(ws, "集成测试")).unwrap();
    assert!(!plan.semantic.is_empty(), "先得有条目才能测截断");
    // 扫一整个预算区间：按字节切片时只要有一个预算落在 UTF-8 中间就会 panic。
    for budget in 60..500 {
        if let Some(out) = engine.format_recall_for_context(&plan, budget) {
            assert!(
                out.chars().count() <= budget,
                "budget={budget} 时输出了 {} 字符",
                out.chars().count()
            );
        }
    }
}

// --- 存储层：迁移与持久化 ---

#[test]
fn migration_is_idempotent_on_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("m.db");
    let first = SqliteMemoryStore::open(&path).unwrap();
    first
        .insert_semantic("/ws/m", "survives reopen", MemorySource::UserSaid, 0.8)
        .unwrap();
    drop(first);

    let second = SqliteMemoryStore::open(&path).expect("重复打开不能因迁移已执行而失败");
    let active = second.list_semantic_active("/ws/m").unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].content, "survives reopen");
}

// --- LLM 仲裁的失败回退 ---

#[test]
fn belief_http_arbitrator_falls_back_to_rules_when_unreachable() {
    // 127.0.0.1:9 = discard 端口，连接必然被拒。
    let arb = HttpBeliefArbitrator::new("http://127.0.0.1:9/arbitrate".into());
    let revision = arb
        .arbitrate("frontend deps use pnpm", &[])
        .expect("网关不可达时必须回退规则，而不是把写入失败冒泡上去");
    // 规则分支对「无可比较候选」的结论是 Fork = 新事实，正常插入。
    assert_eq!(revision.action, mens0_contract::BeliefAction::Fork);
}

#[test]
fn unrelated_polarities_do_not_revoke_global_or_local_facts() {
    let (_dir, engine) = temp_engine();
    let workspace = "/ws/local";
    retain(&engine, GLOBAL_WORKSPACE_ID, "Always check Rust formatting before release");
    retain(&engine, workspace, "Always list the build artifacts");
    retain(&engine, workspace, "Never use tabs in Markdown tables");

    let active = engine.repo.list_semantic_active(workspace).unwrap();
    assert_eq!(active.len(), 3);
}

#[test]
fn correction_is_scoped_and_preserves_history() {
    use mens0_contract::WriteOutcome;

    let (_dir, engine) = temp_engine();
    retain(&engine, GLOBAL_WORKSPACE_ID, "original fact");
    let original = engine.repo.list_semantic_active(GLOBAL_WORKSPACE_ID).unwrap().remove(0);
    let mut request = RetainSemanticRequest {
        workspace_id: "/ws/local".into(),
        content: "corrected fact".into(),
        source: MemorySource::UserConfirmed,
        confidence: None,
        user_confirmed_inferred: false,
        provenance: Default::default(),
    };
    assert!(matches!(
        engine.replace_semantic(&original.id, &request).unwrap(),
        WriteOutcome::Rejected { .. },
    ));
    assert!(engine.repo.get_semantic(&original.id).unwrap().is_some());

    request.workspace_id = GLOBAL_WORKSPACE_ID.into();
    let WriteOutcome::Appended { id } = engine.replace_semantic(&original.id, &request).unwrap() else {
        panic!("authorized correction did not append");
    };
    let successor = engine.repo.get_semantic(&id).unwrap().unwrap();
    assert_eq!(successor.supersedes.as_deref(), Some(original.id.as_str()));
    assert!(engine.repo.get_semantic(&original.id).unwrap().is_none());
    assert!(matches!(
        engine.replace_semantic(&original.id, &request).unwrap(),
        WriteOutcome::Duplicate { existing_id } if existing_id == id,
    ));
}

#[test]
fn session_retry_upserts_a_single_episode_and_keeps_the_counter() {
    let (dir, first_engine) = temp_engine();
    let second_engine = engine_in(&dir);
    let mut request = CommitSessionRequest {
        workspace_id: "/ws/retry".into(),
        session_root_run_id: "root-run".into(),
        title: "initial snapshot".into(),
        narrative: String::new(),
        coverage: vec![],
        files_changed: vec!["src/main.rs".into()],
        outcome_excerpt: String::new(),
        digest_line: Some("explicit digest".into()),
    };
    let (first, second) = std::thread::scope(|scope| {
        let first = scope.spawn(|| first_engine.commit_session(&request).unwrap());
        let second = scope.spawn(|| second_engine.commit_session(&request).unwrap());
        (first.join().unwrap(), second.join().unwrap())
    });
    assert_eq!(first, second);
    request.title = "later continuation snapshot".into();
    assert_eq!(first_engine.commit_session(&request).unwrap(), first);
    let episodes = first_engine.repo.list_episodes_active(&request.workspace_id, 10).unwrap();
    assert_eq!(episodes.len(), 1);
    assert_eq!(episodes[0].title, request.title);
    assert_eq!(first_engine.repo.get_workspace_meta(&request.workspace_id).unwrap().sessions_since_consolidate, 1);
    assert_eq!(first_engine.repo.list_semantic_active(&request.workspace_id).unwrap().len(), 1);

    let plan = first_engine.recall(&RecallCue {
        workspace_id: request.workspace_id.clone(),
        user_prompt: "unrelated question about quality".into(),
        active_coverage: vec![mens0_contract::CoverageRef {
            path: "src/main.rs".into(),
            start_line: 1,
            end_line: 12,
        }],
    }).unwrap();
    assert_eq!(plan.episodes[0].id, first);
}

#[test]
fn graph_expansion_can_retrieve_a_fact_without_query_terms() {
    let (_dir, engine) = temp_engine();
    let workspace = "/ws/graph";
    let source = MemorySource::Inferred;
    let connector = "src/retry.rs config/worker.toml";
    let target = "config/worker.toml stores checkpoints";
    for content in [connector, target] {
        let mens0_contract::WriteOutcome::Appended { id } = engine.repo
            .insert_semantic(workspace, content, source, 1.0).unwrap() else {
                panic!("failed to set up graph fixture");
            };
        engine.repo.index_semantic_graph(workspace, &id, content).unwrap();
    }
    let query = cue(workspace, "src/retry.rs");
    let mut config = engine.config.clone();
    config.graph_recall_hops = 0;
    let lexical_only = MemoryEngine::new(engine.repo.clone(), config).recall(&query).unwrap();
    assert!(lexical_only.semantic.iter().all(|entry| entry.content != target));
    let graph = engine.recall(&query).unwrap();
    assert!(graph.semantic.iter().any(|entry| entry.content == target));
    let unrelated = engine.recall(&cue(workspace, "zzquux")).unwrap();
    assert!(unrelated.semantic.is_empty());
}

#[test]
fn historical_episode_snapshots_do_not_consume_the_recall_limit() {
    let (dir, old_engine) = temp_engine();
    let mut request = CommitSessionRequest {
        workspace_id: "ws".into(),
        session_root_run_id: "older-session".into(),
        title: "older session".into(),
        narrative: String::new(),
        coverage: Vec::new(),
        files_changed: vec!["old.rs".into()],
        outcome_excerpt: String::new(),
        digest_line: None,
    };
    let old_engine_repo = &old_engine.repo;
    old_engine_repo.insert_episode(&request).unwrap();
    request.session_root_run_id = "repeated-session".into();
    for i in 0..8 {
        request.title = format!("snapshot {i}");
        request.files_changed = vec![format!("src/{i}.rs")];
        old_engine_repo.insert_episode(&request).unwrap();
    }

    let engine = engine_in(&dir);
    let active = engine.repo.list_episodes_active("ws", 2).unwrap();
    assert_eq!(active.len(), 2);
    assert!(active.iter().any(|entry| entry.session_root_run_id == "older-session"));
    let repeated = active.iter().find(|entry| entry.session_root_run_id == "repeated-session").unwrap();
    assert_eq!(repeated.files_changed.len(), 8);

    request.title = "newer terminal snapshot".into();
    let newest = i64::MAX - 1_000;
    assert_eq!(engine.commit_session_at(&request, Some(newest)).unwrap(), repeated.id);
    request.title = "stale terminal retry".into();
    assert_eq!(engine.commit_session_at(&request, Some(newest - 1)).unwrap(), repeated.id);
    let newest = engine.repo.list_episodes_active("ws", 2).unwrap().remove(0);
    assert_eq!(newest.title, "newer terminal snapshot");
}

#[test]
fn graph_and_lexical_recall_agree_on_paths_and_package_names() {
    let (_dir, engine) = temp_engine();
    let ws = "/probe";
    let entries = [
        "pnpm uses frozen lockfiles",
        "npm runs ci",
        "src/billing/mod.rs owns invoices",
        "src/log/mod.rs sets verbosity",
    ];
    for entry in entries {
        let mens0_contract::WriteOutcome::Appended { id } = engine
            .repo
            .insert_semantic(ws, entry, MemorySource::UserSaid, 0.6)
            .unwrap()
        else {
            panic!("could not set up graph fixture");
        };
        engine.repo.index_semantic_graph(ws, &id, entry).unwrap();
    }
    for hops in [0, 2] {
        let mut config = engine.config.clone();
        config.graph_recall_hops = hops;
        let engine = MemoryEngine::new(engine.repo.clone(), config);
        for (query, expected) in [
            ("pnpm", vec![0]),
            ("npm", vec![1]),
            ("src/billing/mod.rs:2-8", vec![2]),
            (r".\src\log\mod.rs", vec![3]),
            ("src/new/mod.rs", vec![]),
            ("mod.rs", vec![2, 3]),
        ] {
            let plan = engine.recall(&cue(ws, query)).unwrap();
            let mut ids: Vec<_> = plan
                .semantic
                .iter()
                .map(|e| entries.iter().position(|x| x == &e.content).unwrap())
                .collect();
            ids.sort_unstable();
            assert_eq!(ids, expected, "{query}, hops={hops}");
        }
    }
}

#[test]
fn graph_ignores_stale_entity_links_and_revoked_connectors() {
    let (_dir, engine) = temp_engine();
    let ws = "/legacy";
    let insert = |text: &str, indexed: &str| {
        let mens0_contract::WriteOutcome::Appended { id } = engine
            .repo
            .insert_semantic(ws, text, MemorySource::UserSaid, 0.6)
            .unwrap()
        else {
            panic!("could not set up graph fixture");
        };
        engine.repo.index_semantic_graph(ws, &id, indexed).unwrap();
        id
    };
    let pnpm = insert("pnpm install", "npm pnpm install");
    let npm = insert("npm ci", "npm ci");
    let ids = |q: &str| engine.repo.graph_expand_semantic_ids(ws, q, 2).unwrap();
    assert_eq!(ids("pnpm"), [pnpm]);
    assert_eq!(ids("npm"), [npm]);
    let connector = insert("src/job.rs config/job.toml", "src/job.rs config/job.toml");
    let target = insert(
        "config/job.toml records jobs",
        "config/job.toml records jobs",
    );
    assert!(ids("src/job.rs").contains(&target));
    assert!(engine.repo.revoke_semantic(&connector).unwrap());
    assert!(ids("src/job.rs").is_empty());
    assert_eq!(ids("config/job.toml"), [target]);
}
