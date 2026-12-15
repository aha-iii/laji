use std::sync::Arc;

use mens0_contract::{MemorySource, RecallCue, RetainSemanticRequest};
use mens0_ports::MemoryRepository;
use mens0_service::MemoryEngine;
use mens0_store::SqliteMemoryStore;

#[test]
fn retain_and_recall_semantic_via_engine() {
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("m.db");
    let store = SqliteMemoryStore::open(&db).unwrap();
    let repo: Arc<dyn MemoryRepository> = Arc::new(store);
    let engine = MemoryEngine::new(repo, Default::default());
    let ws = "/ws/test".to_string();
    let out = engine
        .retain_semantic(&RetainSemanticRequest {
            workspace_id: ws.clone(),
            content: "prefer pnpm".into(),
            source: MemorySource::UserConfirmed,
            confidence: None,
            user_confirmed_inferred: false,
            provenance: Default::default(),
        })
        .unwrap();
    assert!(matches!(out, mens0_contract::WriteOutcome::Appended { .. }));
    let plan = engine
        .recall(&RecallCue {
            workspace_id: ws,
            user_prompt: "package manager preference".into(),
            active_coverage: vec![],
        })
        .unwrap();
    assert!(!plan.semantic.is_empty());
}
