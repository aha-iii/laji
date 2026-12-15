//! 召回质量基准：词法 vs 语义重排，输出 MRR / Recall@k。
//!
//! ```text
//! cargo run -p mens0-service --example recall_bench
//! cargo run -p mens0-service --example recall_bench -- --embedding-url http://127.0.0.1:11434/v1/embeddings --embedding-model bge-m3
//! ```
//!
//! 不给 `--embedding-url` 时用内置的字符 n-gram 假向量——它只能证明**管线**通（宽召回、
//! 重排、截断、缓存），不能证明语义质量；真分数必须让真模型跑。报告里会写明用的是哪种。

use std::path::PathBuf;
use std::sync::Arc;

use mens0_config::MemorySection;
use mens0_contract::{MemoryResult, MemorySource, RecallCue, RecallPlan};
use mens0_core::{content_hash, RecallPolicy};
use mens0_ports::{EmbeddingBackend, MemoryRepository};
use mens0_service::{embedding_from_config, RecallFacade, ReconsolidationJob};
use mens0_store::SqliteMemoryStore;
use serde::Deserialize;

#[derive(Deserialize)]
struct Case {
    name: String,
    entries: Vec<String>,
    queries: Vec<Query>,
}

#[derive(Deserialize)]
struct Query {
    q: String,
    /// 期望被召回条目里的唯一子串。
    expect: String,
}

#[derive(Default)]
struct Report {
    queries: usize,
    hits_at_k: usize,
    hits_at_1: usize,
    reciprocal_rank: f64,
}

impl Report {
    fn add(&mut self, rank: Option<usize>, k: usize) {
        self.queries += 1;
        if let Some(rank) = rank {
            if rank <= k {
                self.hits_at_k += 1;
                self.reciprocal_rank += 1.0 / rank as f64;
                if rank == 1 {
                    self.hits_at_1 += 1;
                }
            }
        }
    }

    fn mrr(&self) -> f64 {
        ratio(self.reciprocal_rank, self.queries)
    }
    fn recall_at_1(&self) -> f64 {
        ratio(self.hits_at_1 as f64, self.queries)
    }
    fn recall_at_k(&self) -> f64 {
        ratio(self.hits_at_k as f64, self.queries)
    }
}

fn ratio(part: f64, total: usize) -> f64 {
    if total == 0 {
        0.0
    } else {
        part / total as f64
    }
}

/// 字符 n-gram 哈希装桶：确定性、零依赖，用来验证管线而非语义。
struct CharNgramEmbed;

impl EmbeddingBackend for CharNgramEmbed {
    fn model(&self) -> &str {
        "synthetic-char-ngram-128"
    }

    fn embed(&self, texts: &[String]) -> MemoryResult<Vec<Vec<f32>>> {
        const DIM: usize = 128;
        Ok(texts
            .iter()
            .map(|text| {
                let chars: Vec<char> = text.chars().filter(|c| !c.is_whitespace()).collect();
                let mut v = vec![0f32; DIM];
                for c in &chars {
                    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
                    h ^= u64::from(*c as u32);
                    h = h.wrapping_mul(0x100_0000_01b3);
                    v[(h % DIM as u64) as usize] += 1.0;
                }
                for w in chars.windows(2) {
                    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
                    for c in w {
                        h ^= u64::from(*c as u32);
                        h = h.wrapping_mul(0x100_0000_01b3);
                    }
                    v[(h % DIM as u64) as usize] += 2.0;
                }
                let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
                if norm > 0.0 {
                    for x in &mut v {
                        *x /= norm;
                    }
                }
                v
            })
            .collect())
    }
}

fn main() {
    let mut cases_path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../eval/recall_zh.jsonl");
    let mut url = String::new();
    let mut model = String::new();
    let mut pool = 32usize;
    let mut k = 3usize;
    let mut top_k = 3usize;
    let mut verbose = false;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--cases" => cases_path = PathBuf::from(args.next().expect("--cases 需要一个路径")),
            "--embedding-url" => url = args.next().expect("--embedding-url 需要值"),
            "--embedding-model" => model = args.next().expect("--embedding-model 需要值"),
            "--pool" => {
                pool = args
                    .next()
                    .expect("--pool 需要值")
                    .parse()
                    .expect("pool 不是数字")
            }
            "--k" | "-k" => {
                k = args
                    .next()
                    .expect("--k 需要值")
                    .parse()
                    .expect("k 不是数字")
            }
            "--top-k" => {
                top_k = args
                    .next()
                    .expect("--top-k 需要值")
                    .parse()
                    .expect("top-k 不是数字")
            }
            "--verbose" | "-v" => verbose = true,
            other => {
                eprintln!("未知参数：{other}");
                std::process::exit(2);
            }
        }
    }

    let raw = std::fs::read_to_string(&cases_path)
        .unwrap_or_else(|e| panic!("读不到 {}：{e}", cases_path.display()));
    let cases: Vec<Case> = raw
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("cases 里有一行不是合法 JSON"))
        .collect();

    let section = MemorySection {
        recall_embedding_url: url.clone(),
        recall_embedding_model: model.clone(),
        ..MemorySection::default()
    };
    let configured = embedding_from_config(&section);
    let (rerank, label) = match configured {
        Some(b) => {
            let label = format!("http({url}, model={})", b.model());
            (b, label)
        }
        None => (
            Arc::new(CharNgramEmbed) as Arc<dyn EmbeddingBackend>,
            "synthetic-char-ngram（只验证管线，不是语义质量）".to_string(),
        ),
    };

    let base = MemorySection::default().recall_policy();
    let mut lexical_policy = base.clone();
    lexical_policy.top_k_semantic = top_k;
    let mut wide_policy = lexical_policy.clone();
    wide_policy.min_score = 0.0;
    let lexical = run(&cases, None, lexical_policy, pool, k, verbose);
    let wide_lexical = run(&cases, None, wide_policy, pool, k, verbose);
    let reranked = run(
        &cases,
        Some(rerank.as_ref()),
        base_with_top_k(&base, top_k),
        pool,
        k,
        verbose,
    );

    println!(
        "\ncases={} queries={} k={} top_k={} pool={} rerank={label}",
        cases.len(),
        lexical.queries,
        k,
        top_k,
        pool
    );
    println!("\n{:<22}{:>8}{:>8}{:>8}", "arm", "MRR", "R@1", "R@k");
    println!("{:-<46}", "");
    let row = |name: &str, r: &Report| {
        println!(
            "{:<22}{:>8.3}{:>8.3}{:>8.3}",
            name,
            r.mrr(),
            r.recall_at_1(),
            r.recall_at_k()
        );
    };
    row("lexical", &lexical);
    row("lexical (min_score=0)", &wide_lexical);
    row("rerank", &reranked);
    println!("{:-<46}", "");
    println!(
        "{:<22}{:>+8.3}{:>+8.3}{:>+8.3}",
        "delta",
        reranked.mrr() - lexical.mrr(),
        reranked.recall_at_1() - lexical.recall_at_1(),
        reranked.recall_at_k() - lexical.recall_at_k()
    );
}

fn run(
    cases: &[Case],
    embedder: Option<&dyn EmbeddingBackend>,
    policy: RecallPolicy,
    pool: usize,
    k: usize,
    verbose: bool,
) -> Report {
    let mut report = Report::default();
    for case in cases {
        for query in &case.queries {
            let dir = tempfile::tempdir().expect("建临时目录失败");
            let store = SqliteMemoryStore::open(&dir.path().join("brain.db")).expect("开库失败");
            // 打乱插入顺序：否则「答案在第一条」会白送分给分数相同时的稳定排序。
            let mut order: Vec<usize> = (0..case.entries.len()).collect();
            order.sort_by_key(|&i| content_hash(&case.entries[i]));
            for i in order {
                store
                    .insert_semantic(&case.name, &case.entries[i], MemorySource::UserSaid, 0.6)
                    .expect("写条目失败");
            }
            let cue = RecallCue {
                workspace_id: case.name.clone(),
                user_prompt: query.q.clone(),
                active_coverage: Vec::new(),
            };
            let plan: RecallPlan = RecallFacade {
                repo: &store,
                recall: policy.clone(),
                reconsolidation: ReconsolidationJob { on_recall: false },
                embedder,
                embedding_pool: pool,
            }
            .recall(&cue)
            .expect("召回失败");

            let rank = rank_of(&plan, &query.expect);
            if verbose {
                println!(
                    "  [{:<16}] rank={:<4} q={}",
                    case.name,
                    rank.map(|r| r.to_string()).unwrap_or_else(|| "miss".into()),
                    query.q
                );
            }
            report.add(rank, k);
        }
    }
    report
}

fn base_with_top_k(base: &RecallPolicy, top_k: usize) -> RecallPolicy {
    let mut policy = base.clone();
    policy.top_k_semantic = top_k;
    policy
}

fn rank_of(plan: &RecallPlan, expect: &str) -> Option<usize> {
    plan.semantic
        .iter()
        .position(|e| e.content.contains(expect))
        .map(|i| i + 1)
}
