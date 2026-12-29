//! Replay JSON cases through SQLite and the default recall policy, including
//! graph links. Input entries are unverified. Output indices refer to the
//! original array. Each query gets its own DB to avoid recall reinforcement.
use std::io;
use std::time::Instant;

use mens0_config::MemorySection;
use mens0_contract::{MemorySource, RecallCue, WriteOutcome};
use mens0_core::content_hash;
use mens0_ports::MemoryRepository;
use mens0_service::{RecallFacade, ReconsolidationJob};
use mens0_store::SqliteMemoryStore;
use serde::Deserialize;

#[derive(Deserialize)]
struct Case {
    entries: Vec<String>,
    queries: Vec<String>,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cases: Vec<Case> = serde_json::from_reader(io::stdin())?;
    let policy = MemorySection::default().recall_policy();
    for (case_id, case) in cases.iter().enumerate() {
        let mut order: Vec<_> = (0..case.entries.len()).collect();
        order.sort_by_key(|&i| content_hash(&case.entries[i]));
        for (query_id, prompt) in case.queries.iter().enumerate() {
            let dir = tempfile::tempdir()?;
            let store = SqliteMemoryStore::open(&dir.path().join("memory.db"))?;
            for &i in &order {
                let text = &case.entries[i];
                let WriteOutcome::Appended { id } =
                    store.insert_semantic("probe", text, MemorySource::UserSaid, 0.6)?
                else {
                    return Err(format!("unexpected duplicate entry {i}").into());
                };
                store.index_semantic_graph("probe", &id, text)?;
            }
            let cue = RecallCue {
                workspace_id: "probe".into(),
                user_prompt: prompt.clone(),
                active_coverage: vec![],
            };
            let start = Instant::now();
            let plan = RecallFacade {
                repo: &store,
                recall: policy.clone(),
                reconsolidation: ReconsolidationJob { on_recall: false },
                embedder: None,
                embedding_pool: 32,
            }
            .recall(&cue)?;
            let micros = start.elapsed().as_micros();
            let hits: Vec<_> = plan
                .semantic
                .iter()
                .map(|e| case.entries.iter().position(|s| s == &e.content).unwrap())
                .collect();
            println!("{}", serde_json::json!([case_id, query_id, hits, micros]));
        }
    }
    Ok(())
}
