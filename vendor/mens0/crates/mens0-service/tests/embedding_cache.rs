//! 条目向量持久化：跨进程复用、正文改写后失效。
//!
//! 断言指向同一件事——**稳态召回不该为不变的条目付网关钱**。旧实现每次召回都把
//! 整个候选池重新 embed 一遍，重启进程更是从零开始。

use std::sync::Mutex;

use mens0_config::MemorySection;
use mens0_contract::{CachedEmbedding, MemoryResult, MemorySource, RecallCue, RecallPlan};
use mens0_core::content_hash;
use mens0_ports::{EmbeddingBackend, MemoryRepository};
use mens0_service::{RecallFacade, ReconsolidationJob};
use mens0_store::SqliteMemoryStore;

const WS: &str = "/tmp/ws-embedding-cache";
const LEXICAL: &str = "跑测试要用 npm";
const PARAPHRASE: &str = "Java 单元验证须在 Linux 执行";
const QUERY: &str = "跑测试要用什么环境";

/// 无内部缓存，并把每次收到的文本记下来——用来数网关调用量。
#[derive(Default)]
struct CountingEmbed {
    seen: Mutex<Vec<String>>,
}

impl CountingEmbed {
    fn seen(&self) -> Vec<String> {
        self.seen.lock().unwrap().clone()
    }
}

impl EmbeddingBackend for CountingEmbed {
    fn model(&self) -> &str {
        "counting-test-model"
    }

    fn embed(&self, texts: &[String]) -> MemoryResult<Vec<Vec<f32>>> {
        self.seen.lock().unwrap().extend(texts.iter().cloned());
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

fn cue() -> RecallCue {
    RecallCue {
        workspace_id: WS.into(),
        user_prompt: QUERY.into(),
        active_coverage: Vec::new(),
    }
}

fn facade<'a>(
    store: &'a SqliteMemoryStore,
    embedder: &'a dyn EmbeddingBackend,
) -> RecallFacade<'a> {
    RecallFacade {
        repo: store,
        recall: MemorySection::default().recall_policy(),
        reconsolidation: ReconsolidationJob { on_recall: false },
        embedder: Some(embedder),
        embedding_pool: 8,
    }
}

fn seed(path: &std::path::Path) -> SqliteMemoryStore {
    let store = SqliteMemoryStore::open(path).unwrap();
    store
        .insert_semantic(WS, LEXICAL, MemorySource::UserSaid, 0.6)
        .unwrap();
    store
        .insert_semantic(WS, PARAPHRASE, MemorySource::UserSaid, 0.6)
        .unwrap();
    store
}

fn id_of(plan: &RecallPlan, content: &str) -> String {
    plan.semantic
        .iter()
        .find(|e| e.content == content)
        .unwrap_or_else(|| panic!("plan 里没有 {content}"))
        .id
        .clone()
}

#[test]
fn store_roundtrips_vectors_and_ignores_stale_hashes() {
    let dir = tempfile::tempdir().unwrap();
    let store = SqliteMemoryStore::open(&dir.path().join("brain.db")).unwrap();
    let hash = content_hash("任意内容");
    store
        .save_entry_embeddings(
            "m1",
            &[CachedEmbedding::new(
                "entry-1",
                hash.clone(),
                vec![0.25, -1.0, 2.0],
            )],
        )
        .unwrap();

    let hit = store
        .load_entry_embeddings("m1", &[("entry-1".to_string(), hash.clone())])
        .unwrap();
    assert_eq!(hit.len(), 1);
    assert_eq!(hit[0].vec, vec![0.25, -1.0, 2.0]);

    let stale = store
        .load_entry_embeddings("m1", &[("entry-1".to_string(), content_hash("改过的内容"))])
        .unwrap();
    assert!(stale.is_empty(), "正文哈希变了就必须 miss");

    let other_model = store
        .load_entry_embeddings("m2", &[("entry-1".to_string(), hash)])
        .unwrap();
    assert!(other_model.is_empty(), "换模型不能复用旧向量空间");
}

#[test]
fn second_recall_after_restart_only_embeds_the_query() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("brain.db");

    let first_embed = CountingEmbed::default();
    {
        let store = seed(&path);
        facade(&store, &first_embed).recall(&cue()).unwrap();
    }
    let first = first_embed.seen();
    assert!(
        first.iter().any(|t| t == PARAPHRASE) && first.iter().any(|t| t == LEXICAL),
        "首轮必须把候选池全部算出来，实际：{first:?}"
    );

    // 新 store 实例 = 进程重启：进程内缓存全丢，只剩 `entry_embeddings`。
    let second_embed = CountingEmbed::default();
    let store = SqliteMemoryStore::open(&path).unwrap();
    facade(&store, &second_embed).recall(&cue()).unwrap();
    assert_eq!(
        second_embed.seen(),
        vec![QUERY.to_string()],
        "重启后第二轮召回只该为新 query 付一次网关调用"
    );
}

#[test]
fn rewritten_entry_is_reembedded_but_others_are_not() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("brain.db");
    let store = seed(&path);

    let warm = CountingEmbed::default();
    let plan = facade(&store, &warm).recall(&cue()).unwrap();
    let target_id = id_of(&plan, PARAPHRASE);

    let mut entry = store.get_semantic(&target_id).unwrap().unwrap();
    entry.content = "Java 单元验证须在 WSL 里跑".to_string();
    store.update_semantic_entry(&entry).unwrap();

    let after = CountingEmbed::default();
    facade(&store, &after).recall(&cue()).unwrap();
    let seen = after.seen();
    assert!(
        seen.iter().any(|t| t.contains("WSL")),
        "正文改写后必须重算该条目向量，实际：{seen:?}"
    );
    assert!(
        !seen.iter().any(|t| t == PARAPHRASE),
        "没变的条目不该重算，实际：{seen:?}"
    );
}

#[test]
fn cached_paraphrase_can_win_outside_the_remote_candidate_budget() {
    use mens0_contract::WriteOutcome;

    let dir = tempfile::tempdir().unwrap();
    let store = seed(&dir.path().join("brain.db"));
    let embedder = CountingEmbed::default();
    let older = store.list_semantic_active(WS).unwrap().into_iter()
        .find(|entry| entry.content == PARAPHRASE).unwrap();
    let WriteOutcome::Appended { id: foreign } = store
        .insert_semantic("other-workspace", "unrelated private fact", MemorySource::UserSaid, 0.6)
        .unwrap() else { panic!("expected foreign fixture") };
    store.save_entry_embeddings(embedder.model(), &[
        CachedEmbedding::new(older.id.clone(), content_hash(PARAPHRASE), vec![1.0, 0.0]),
        CachedEmbedding::new(foreign, content_hash("unrelated private fact"), vec![1.0, 0.0]),
    ]).unwrap();
    let mut recall = facade(&store, &embedder);
    recall.embedding_pool = 1;
    recall.recall.top_k_semantic = 1;

    let plan = recall.recall(&cue()).unwrap();
    assert_eq!(plan.semantic[0].id, older.id);
    assert_eq!(embedder.seen(), [QUERY, LEXICAL]);
}
