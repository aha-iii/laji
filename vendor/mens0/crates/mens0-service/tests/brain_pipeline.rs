//! 编排层集成：巩固 / 再巩固 / session 经 `MemoryEngine` 全链路。

use std::sync::Arc;
use std::thread;
use std::time::Duration;

use mens0_config::MemorySection;
use mens0_contract::{
    ConversationTurn, IngestConversationRequest, MemorySource, RecallCue, RetainSemanticRequest,
};
use mens0_ports::MemoryRepository;
use mens0_service::MemoryEngine;
use mens0_store::SqliteMemoryStore;

fn engine_in_temp() -> (tempfile::TempDir, MemoryEngine) {
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("m.db");
    let store = SqliteMemoryStore::open(&db).unwrap();
    let repo: Arc<dyn MemoryRepository> = Arc::new(store);
    let engine = MemoryEngine::new(repo, MemorySection::default());
    (tmp, engine)
}

#[test]
fn reconsolidation_strengthens_semantic_after_recall() {
    let (_tmp, engine) = engine_in_temp();
    let ws = "/ws/recon".to_string();
    engine
        .retain_semantic(&RetainSemanticRequest {
            workspace_id: ws.clone(),
            content: "run cargo in WSL only".into(),
            source: MemorySource::UserConfirmed,
            confidence: None,
            user_confirmed_inferred: false,
            provenance: Default::default(),
        })
        .unwrap();
    let before = engine.repo.list_semantic_active(&ws).unwrap()[0].clone();
    engine
        .recall(&RecallCue {
            workspace_id: ws.clone(),
            user_prompt: "where to build rust".into(),
            active_coverage: vec![],
        })
        .unwrap();
    let after = engine.repo.list_semantic_active(&ws).unwrap()[0].clone();
    assert!(
        after.base_weight > before.base_weight || after.confidence > before.confidence,
        "expected strengthen: before={before:?} after={after:?}"
    );
    assert!(after.recall_count >= 1);
}

#[test]
fn consolidate_revokes_duplicate_semantics() {
    let (_tmp, mut engine) = engine_in_temp();
    engine.config.consolidate_min_sessions = 1;
    engine.config.consolidate_interval_hours = 1;
    let ws = "/ws/dedupe".to_string();
    engine
        .repo
        .insert_semantic(&ws, "same fact", MemorySource::UserConfirmed, 1.0)
        .unwrap();
    thread::sleep(Duration::from_millis(5));
    engine
        .repo
        .insert_semantic(&ws, "same fact", MemorySource::UserConfirmed, 1.0)
        .unwrap();
    engine.repo.bump_session_counter(&ws).unwrap();
    let report = engine.consolidate_workspace(&ws).unwrap();
    assert_eq!(report.revoked_duplicates, 1);
    let dupes: Vec<_> = engine
        .repo
        .list_semantic_active(&ws)
        .unwrap()
        .into_iter()
        .filter(|e| e.content == "same fact")
        .collect();
    assert_eq!(dupes.len(), 1);
}

#[test]
fn ingest_conversation_extracts_user_preference() {
    let (_tmp, mut engine) = engine_in_temp();
    engine.config.extract_user_facts = true;
    let ws = "/ws/ingest".to_string();
    let report = engine
        .ingest_conversation(&IngestConversationRequest {
            workspace_id: ws.clone(),
            run_id: "run-1".into(),
            skip_if_remember_tool: true,
            turns: vec![ConversationTurn {
                role: "user".into(),
                content: "Remember: always run cargo in WSL".into(),
                tool_names: vec![],
            }],
        })
        .unwrap();
    assert_eq!(report.facts_written, 1);
    let active = engine.repo.list_semantic_active(&ws).unwrap();
    assert_eq!(active.len(), 1);
    assert!(active[0].content.contains("WSL"));
}

#[test]
fn graph_recall_links_path_entities() {
    let (_tmp, mut engine) = engine_in_temp();
    engine.config.graph_recall_hops = 2;
    let ws = "/ws/graph".to_string();
    engine
        .retain_semantic(&RetainSemanticRequest {
            workspace_id: ws.clone(),
            content: "edit mens0/crates/mens0-core/src/lib.rs often".into(),
            source: MemorySource::UserConfirmed,
            confidence: None,
            user_confirmed_inferred: false,
            provenance: Default::default(),
        })
        .unwrap();
    engine
        .retain_semantic(&RetainSemanticRequest {
            workspace_id: ws.clone(),
            content: "use hybrid recall in mens0-core recall.rs".into(),
            source: MemorySource::UserConfirmed,
            confidence: None,
            user_confirmed_inferred: false,
            provenance: Default::default(),
        })
        .unwrap();
    let plan = engine
        .recall(&RecallCue {
            workspace_id: ws,
            user_prompt: "mens0-core lib.rs".into(),
            active_coverage: vec![],
        })
        .unwrap();
    assert!(
        plan.semantic.len() >= 1,
        "graph recall should surface linked semantics"
    );
}
