//! 语义重排的端到端验证：词法召回给错的答案，被真向量纠正回来。
//!
//! 场景刻意选成「词法零交集」：`Java 单元验证须在 Linux 执行` 与 query
//! `跑测试要用什么环境` 不共享任何 CJK bigram，词法分 0，会被 `min_score` 直接滤掉。
//! 这正是引入 embedding 之前的真实缺口——同义改述召不回来。

use mens0_config::MemorySection;
use mens0_contract::{MemoryResult, MemorySource, RecallCue};
use mens0_ports::{EmbeddingBackend, MemoryRepository};
use mens0_service::{RecallFacade, ReconsolidationJob};
use mens0_store::SqliteMemoryStore;

const WS: &str = "/tmp/ws-rerank";
const LEXICAL: &str = "跑测试要用 npm";
const PARAPHRASE: &str = "Java 单元验证须在 Linux 执行";

struct FakeEmbed;

impl EmbeddingBackend for FakeEmbed {
    fn embed(&self, texts: &[String]) -> MemoryResult<Vec<Vec<f32>>> {
        Ok(texts
            .iter()
            .map(|t| {
                if t.contains("Linux") || t.contains("环境") {
                    vec![1.0, 0.0]
                } else {
                    vec![0.0, 1.0]
                }
            })
            .collect())
    }
}

fn seeded_store() -> (tempfile::TempDir, SqliteMemoryStore) {
    let dir = tempfile::tempdir().unwrap();
    let store = SqliteMemoryStore::open(&dir.path().join("brain.db")).unwrap();
    store
        .insert_semantic(WS, LEXICAL, MemorySource::UserSaid, 0.6)
        .unwrap();
    store
        .insert_semantic(WS, PARAPHRASE, MemorySource::UserSaid, 0.6)
        .unwrap();
    (dir, store)
}

fn cue() -> RecallCue {
    RecallCue {
        workspace_id: WS.into(),
        user_prompt: "跑测试要用什么环境".into(),
        active_coverage: Vec::new(),
    }
}

fn facade<'a>(
    store: &'a SqliteMemoryStore,
    embedder: Option<&'a dyn EmbeddingBackend>,
) -> RecallFacade<'a> {
    RecallFacade {
        repo: store,
        recall: MemorySection::default().recall_policy(),
        reconsolidation: ReconsolidationJob { on_recall: false },
        embedder,
        embedding_pool: 8,
    }
}

#[test]
fn without_embedder_the_paraphrase_is_invisible() {
    let (_dir, store) = seeded_store();
    let plan = facade(&store, None).recall(&cue()).unwrap();
    let contents: Vec<&str> = plan.semantic.iter().map(|e| e.content.as_str()).collect();
    assert!(
        contents.contains(&LEXICAL),
        "词法召回应当命中共享 bigram 的条目，实际：{contents:?}"
    );
    assert!(
        !contents.contains(&PARAPHRASE),
        "未开 embedding 时同义改述不该出现（这正是旧行为的缺口），实际：{contents:?}"
    );
}

#[test]
fn embedder_promotes_the_paraphrase_to_first() {
    let (_dir, store) = seeded_store();
    let fake = FakeEmbed;
    let plan = facade(&store, Some(&fake)).recall(&cue()).unwrap();
    let contents: Vec<&str> = plan.semantic.iter().map(|e| e.content.as_str()).collect();
    assert_eq!(
        contents.first().copied(),
        Some(PARAPHRASE),
        "向量重排应当把语义相关但词法零交集的条目提到第一，实际：{contents:?}"
    );
    assert!(
        contents.contains(&LEXICAL),
        "词法命中项不该被重排丢掉：{contents:?}"
    );
}

#[test]
fn embedder_failure_falls_back_to_lexical_plan() {
    struct BrokenEmbed;
    impl EmbeddingBackend for BrokenEmbed {
        fn embed(&self, _texts: &[String]) -> MemoryResult<Vec<Vec<f32>>> {
            Err(mens0_contract::MemoryError("gateway down".into()))
        }
    }
    let (_dir, store) = seeded_store();
    let broken = BrokenEmbed;
    let with_embed = facade(&store, Some(&broken)).recall(&cue()).unwrap();
    let without = facade(&store, None).recall(&cue()).unwrap();
    let ids = |plan: &mens0_contract::RecallPlan| {
        plan.semantic
            .iter()
            .map(|e| e.id.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        ids(&with_embed),
        ids(&without),
        "embedding 网关挂掉时必须原样保留词法结果"
    );
}
