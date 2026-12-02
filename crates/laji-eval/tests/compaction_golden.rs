//! 压缩回归（golden session）：把一段「真实形状」的长会话灌进 [`CompactionPipeline`]，
//! 钉住压缩**之后**必须仍然成立的性质。
//!
//! 为什么不放在 `fixtures/` 用 replay 跑完整 Run：那里的断言是「任务成不成」。压缩的退化
//! 恰恰是「任务还是成了，但模型开始重做已完成的事 / 谎称看不到之前贴的图 / 反复重读同一个
//! 文件」——这类回归在任务级断言下完全隐形。只有直接检视压缩产物（摘要 + 确定性任务态 +
//! 原文副本指针 + 图片降级结果）才抓得住。
//!
//! 会话刻意做成混合语言、带大段 shell 日志、带一张 inline 截图、todo 状态在中间推进过——
//! 这四点分别对应历史上真实踩过的四个坑（中文低估 token、日志吃掉窗口、图片被删、压缩后
//! 丢掉「做到哪一步」）。

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use futures::stream;
use laji_context::estimate_messages_tokens;
use laji_core::{
    AgentResult, ChatMessage, ContentPart, ImageSource, ModelChunk, ModelClient, ModelConfig,
    ModelStream, Role, TokenUsage, ToolCallRecord, ToolDefinition,
};
use laji_runtime::{CompactionConfig, CompactionPipeline, SUMMARY_MARKER};

// ── 假模型：只负责「回一段摘要」──────────────────────────────────────────────

struct FixedSummary {
    text: String,
    calls: Arc<Mutex<Vec<Vec<ChatMessage>>>>,
}

impl FixedSummary {
    fn new(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            calls: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

#[async_trait]
impl ModelClient for FixedSummary {
    async fn chat_stream(
        &self,
        messages: &[ChatMessage],
        _tools: &[ToolDefinition],
        _config: &ModelConfig,
    ) -> AgentResult<ModelStream> {
        self.calls.lock().unwrap().push(messages.to_vec());
        let chunks: Vec<AgentResult<ModelChunk>> = vec![
            Ok(ModelChunk::TextDelta(self.text.clone())),
            Ok(ModelChunk::Done {
                usage: TokenUsage {
                    input_tokens: 4_200,
                    output_tokens: 180,
                    ..TokenUsage::default()
                },
            }),
        ];
        Ok(Box::pin(stream::iter(chunks)))
    }
}

// ── golden 会话 ──────────────────────────────────────────────────────────────

/// 一段有真实「形状」的日志/文件正文：长、可复现、含中英混排。
fn bulk(tag: &str, lines: usize) -> String {
    (0..lines)
        .map(|i| {
            format!(
                "{tag}[{i:03}] offset={off} len={len} — 规则匹配命中，分块边界处需要与整段结果一致，否则回退整段扫描。",
                off = i * 37,
                len = 512 + i
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn call(id: &str, name: &str, args: serde_json::Value) -> ChatMessage {
    ChatMessage::assistant_with_tools(
        format!("调 {name}"),
        vec![ToolCallRecord {
            id: id.into(),
            name: name.into(),
            arguments_json: args.to_string(),
        }],
    )
}

/// 1x1 PNG：用来验证「旧截图在折叠区里被降级成可回看的资产」而不是被删掉。
const TINY_PNG_B64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/// golden 会话：一次真实的重构任务，从贴截图到跑通测试。
fn golden_session() -> Vec<ChatMessage> {
    let mut m = vec![
        ChatMessage::system("You are Laji, a coding agent."),
        ChatMessage::user(
            "把 src/matcher.rs 的规则匹配改成分块匹配：分块结果必须与整段结果完全一致，\
             并且补上跨块边界的单测。改完跑 cargo test 确认全绿。",
        ),
    ];

    // ① 先读实现（大文件 → 折叠区里最贵的一条）
    m.push(call(
        "r1",
        "builtin:read_file",
        serde_json::json!({"path": "src/matcher.rs"}),
    ));
    m.push(ChatMessage::tool_result("r1", bulk("matcher.rs", 90)));
    m.push(ChatMessage::assistant(
        "读完 matcher.rs：匹配在 `match_rule` 里逐字节扫描，没有分块概念。先记 todo。",
    ));

    // ② 计划（todo 会在中途推进，压缩必须读到**最新**那份）
    m.push(call(
        "t1",
        "builtin:update_todos",
        serde_json::json!({"todos": [
            {"content": "读懂 match_rule 的扫描逻辑", "status": "completed"},
            {"content": "抽出 chunk 迭代器", "status": "in_progress"},
            {"content": "跨块边界补单测", "status": "pending"},
            {"content": "更新 README 的匹配说明", "status": "pending"}
        ]}),
    ));
    m.push(ChatMessage::tool_result("t1", "4 todos"));

    // ③ 读文档 + 改实现
    m.push(call(
        "r2",
        "builtin:read_file",
        serde_json::json!({"path": "README.md"}),
    ));
    m.push(ChatMessage::tool_result("r2", bulk("README.md", 40)));
    m.push(call(
        "w1",
        "builtin:write_file",
        serde_json::json!({"path": "src/matcher.rs", "content": bulk("// patched", 20)}),
    ));
    m.push(ChatMessage::tool_result("w1", "wrote 1240 bytes"));

    // ④ 用户贴的截图（inline，无 path）——旧实现会在这里把图彻底删掉
    m.push(ChatMessage::user_with_media(
        "这个报错截图里第二行是断言的期望值，按它改。",
        vec![ContentPart::Image {
            mime_type: "image/png".into(),
            source: ImageSource::InlineBase64 {
                data: TINY_PNG_B64.into(),
            },
        }],
    ));

    // ⑤ 跑测试（日志很长）
    m.push(call(
        "s1",
        "builtin:run_terminal",
        serde_json::json!({"command": "cargo test -p matcher"}),
    ));
    m.push(ChatMessage::tool_result(
        "s1",
        format!(
            "running 12 tests\ntest chunk_boundary ... FAILED\n{}\nfailures:\n    chunk_boundary\n\ntest result: FAILED. 11 passed; 1 failed",
            bulk("assert", 70)
        ),
    ));
    m.push(ChatMessage::assistant(
        "chunk_boundary 挂了：跨块时尾部残留没被再喂一次。补一个 carry 缓冲。",
    ));

    // ⑥ 批量改（files 数组形态），再读测试文件
    m.push(call(
        "e1",
        "builtin:edit_files",
        serde_json::json!({"files": [
            {"path": "src/matcher.rs"},
            {"path": "src/chunk.rs"}
        ]}),
    ));
    m.push(ChatMessage::tool_result("e1", "2 files edited"));
    m.push(call(
        "r3",
        "builtin:read_file",
        serde_json::json!({"path": "tests/matcher_test.rs"}),
    ));
    m.push(ChatMessage::tool_result("r3", bulk("matcher_test.rs", 50)));

    // ⑦ 用户追加需求 + 后续几轮
    m.push(ChatMessage::user(
        "顺便把 README 里「整段扫描」的描述也改掉，别自相矛盾。",
    ));
    m.push(call(
        "w2",
        "builtin:write_file",
        serde_json::json!({"path": "README.md", "content": bulk("README", 12)}),
    ));
    m.push(ChatMessage::tool_result("w2", "wrote 640 bytes"));
    m.push(call(
        "s2",
        "builtin:run_terminal",
        serde_json::json!({"command": "cargo test -p matcher"}),
    ));
    m.push(ChatMessage::tool_result(
        "s2",
        format!("all green\n{}", bulk("ok", 30)),
    ));
    m.push(ChatMessage::assistant("全绿了，顺手把 todo 收尾。"));
    m.push(call(
        "t2",
        "builtin:update_todos",
        serde_json::json!({"todos": [
            {"content": "读懂 match_rule 的扫描逻辑", "status": "completed"},
            {"content": "抽出 chunk 迭代器", "status": "completed"},
            {"content": "跨块边界补单测", "status": "in_progress"},
            {"content": "更新 README 的匹配说明", "status": "pending"}
        ]}),
    ));
    m.push(ChatMessage::tool_result("t2", "4 todos"));

    // ⑧ 收尾几轮：把最后一次 update_todos **推折叠区里去**（留 6 轮近端窗口）。
    //    这是最要紧的一格：等它落到近端窗口里，模型本来就看得到 todo，测不出「摘要漏了、
    //    快照补上」这条性质。
    m.push(call(
        "r4",
        "builtin:read_file",
        serde_json::json!({"path": "src/chunk.rs"}),
    ));
    m.push(ChatMessage::tool_result("r4", bulk("chunk.rs", 30)));
    m.push(call(
        "s3",
        "builtin:run_terminal",
        serde_json::json!({"command": "cargo fmt --check"}),
    ));
    m.push(ChatMessage::tool_result(
        "s3",
        format!("Diff in 2 files\n{}", bulk("fmt", 20)),
    ));
    m.push(call(
        "s4",
        "builtin:run_terminal",
        serde_json::json!({"command": "cargo clippy -p matcher"}),
    ));
    m.push(ChatMessage::tool_result(
        "s4",
        format!("warning: unused import\n{}", bulk("clippy", 20)),
    ));
    m.push(ChatMessage::assistant(
        "fmt/clippy 只剩一个 unused import，清掉就收工。",
    ));
    m
}

fn golden_cfg() -> CompactionConfig {
    CompactionConfig {
        compact_at_tokens: 1_000,
        compact_at_messages: 0,
        keep_recent_turns: 6,
        tool_output_max_chars: 4_000,
        summary_max_tokens: 900,
        compact_pressure_ratio: 0.0,
        prune_before_compact: true,
        prune_tool_result_chars: 4_000,
        collapse_stale_reads: true,
        compact_overflow_aggressive: true,
        caveman_enabled: false,
        async_compact_enabled: false,
        extractive_tool_output_enabled: true,
        extractive_tool_output_trigger_chars: 2_000,
        media_downsample_max_edge: 0, // 这一例要验 T2/T3；T1 由 media_strip 自己的单测覆盖
        media_downsample_jpeg_quality: 85,
        compact_on_milestone: true,
        // 校验路径覆盖是独立机制，有专门单测；这里要的是「压缩产物形状」，别混进第二个变量。
        summary_validate_paths: false,
        send_tool_schemas: false,
    }
}

const SUMMARY: &str = "## Completed\n\
- 读完 src/matcher.rs（match_rule 逐字节扫描）\n\
- 抽出 chunk 迭代器并把 match_rule 改成按块喂\n\
- 修了跨块尾部残留（carry 缓冲），补 tests/matcher_test.rs 的 chunk_boundary\n\
- cargo test -p matcher 全绿\n\
## Key findings\n\
- 分块结果必须与整段一致，否则回退整段扫描\n\
- 边界问题出在尾部残留没有跨块重喂\n\
## Decisions and reasons\n\
- 选 carry 缓冲而不是把块开大：块大小是外部参数，改大只是掩盖边界\n\
- 否决了「整段扫描兜底」：那等于没做分块\n\
## Files opened and changes made\n\
- src/matcher.rs：match_rule 改为按块 + carry\n\
- src/chunk.rs：新增 carry 交接\n\
- tests/matcher_test.rs：补 chunk_boundary\n\
- README.md：待改「整段扫描」的描述\n\
## Open items\n\
- README.md 的匹配说明还没改\n\
- chunk_boundary 尚未在 CI 上跑过\n";

fn is_paired(messages: &[ChatMessage]) -> bool {
    use std::collections::HashSet;
    let mut open: HashSet<String> = HashSet::new();
    for m in messages {
        if let Some(calls) = &m.tool_calls {
            for c in calls {
                open.insert(c.id.clone());
            }
        }
        if m.role == Role::Tool {
            let id = m.tool_call_id.clone().unwrap_or_default();
            if !open.remove(&id) {
                return false; // 孤立结果
            }
        }
    }
    open.is_empty()
}

// ── 测试 ────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn golden_session_compacts_without_losing_the_thread() {
    let dir = tempfile::tempdir().unwrap();
    let mut msgs = golden_session();
    let before_tokens = estimate_messages_tokens(&msgs);
    let before_len = msgs.len();
    assert!(
        before_tokens > 5_000,
        "golden 会话得够长才有压缩可言（{before_tokens}）"
    );

    let cfg = golden_cfg();
    let model = FixedSummary::new(SUMMARY);
    let pipeline = CompactionPipeline::new(&cfg).with_workspace(dir.path());
    let out = pipeline
        .compact(
            &model,
            &ModelConfig::direct("mock", "mock", ""),
            &[],
            &mut msgs,
            false,
        )
        .await
        .expect("golden 会话必须可折叠");

    // ① 真的省了：不是「压了但一样大」的假压缩。
    assert!(out.after_tokens < out.before_tokens);
    assert_eq!(
        model.calls.lock().unwrap().len(),
        1,
        "一次折叠只该发一次摘要请求"
    );
    // `out.before_tokens` 是 **pre_compact 之后** 的口径（prune / 折叠陈旧读 已经生效），
    // 所以只会比原始估算小或相等——两条口径都要钉住，防止有人把它改成压缩前的读数。
    assert!(
        out.before_tokens <= before_tokens,
        "报告前值不能大于真实估算（{} vs {before_tokens}）",
        out.before_tokens
    );
    assert!(
        (out.after_tokens as f64) < (out.before_tokens as f64) * 0.7,
        "折叠至少省 30%（{} → {}）",
        out.before_tokens,
        out.after_tokens
    );
    assert!(
        (out.after_tokens as f64) < (before_tokens as f64) * 0.5,
        "连 pre 阶段一起算，整体至少砍半（原始 {before_tokens} → {}）",
        out.after_tokens
    );
    assert_eq!(msgs.len(), out.messages_after as usize);

    // ② INV-2：只留一条摘要，且位置在 system 之后、原任务锚点之后。
    let summaries: Vec<usize> = msgs
        .iter()
        .enumerate()
        .filter(|(_, m)| m.content.starts_with(SUMMARY_MARKER))
        .map(|(i, _)| i)
        .collect();
    assert_eq!(summaries.len(), 1, "压缩后只能有一条摘要");
    let si = summaries[0];
    assert_eq!(msgs[0].role, Role::System);
    assert!(
        msgs[1].content.contains("分块匹配"),
        "原任务锚点必须留在摘要之前：{}",
        msgs[1].content
    );
    assert!(si > 1);

    // ③ 网关契约：tool_call 与 tool 结果必须成对（否则下一次请求 400）。
    assert!(is_paired(&msgs), "压缩产物破坏了 tool 配对");

    // ④ 确定性任务态：最新那份 todo、未完成的步骤、动过的文件，都得在。
    let summary = &msgs[si].content;
    assert!(summary.contains("## Task state"), "{summary}");
    assert!(
        summary.contains("2 open / 4 total"),
        "todo 计数必须来自最后一次 update_todos：{summary}"
    );
    assert!(
        summary.contains("▶ 跨块边界补单测"),
        "进行中的步骤要能一眼看出：{summary}"
    );
    assert!(
        !summary.contains("读懂 match_rule"),
        "已完成步骤不该再占位：{summary}"
    );
    for path in ["src/matcher.rs", "src/chunk.rs", "README.md"] {
        assert!(
            summary.contains(path),
            "改动过的文件 {path} 丢了：{summary}"
        );
    }

    // ⑤ 原文副本：指针可解析到真实文件，内容就是压缩前的整段历史。
    let span_rel = format!(".laji/compaction/{}.json", out.compaction_id);
    assert!(
        summary.contains(&span_rel),
        "摘要必须给出原文副本路径：{summary}"
    );
    let span_abs = dir
        .path()
        .join(span_rel.replace('/', std::path::MAIN_SEPARATOR_STR));
    let span_raw = std::fs::read_to_string(&span_abs).expect("原文副本必须真的落盘");
    let span: Vec<ChatMessage> = serde_json::from_str(&span_raw).expect("副本应是合法 JSON");
    assert_eq!(span.len(), before_len, "副本必须是压缩前的完整历史");
    assert!(
        span.iter().any(|m| m.content.contains("分块匹配")),
        "副本里要有原任务"
    );

    // ⑥ 图片：折叠区里的 inline 截图必须**先落盘再降级**，并且把资产路径写回摘要——
    //    否则那段正文连同占位行一起被摘要替换，模型再也不知道图存在过（历史 bug：
    //    模型只能说「你贴的截图被压缩丢了」）。
    assert!(out.stripped_images >= 1, "旧截图应被降级");
    assert!(
        summary.contains("## Images no longer inline"),
        "摘要里必须有图片清单：{summary}"
    );
    assert!(
        summary.contains(".laji/media/assets/"),
        "清单要给的是可 read_file 的资产路径：{summary}"
    );
    assert!(
        summary.contains("do not tell the user you never saw them"),
        "得明确挡住「我看不到图」这种回答：{summary}"
    );
    let assets = dir.path().join(".laji").join("media").join("assets");
    assert!(
        assets.exists() && std::fs::read_dir(&assets).unwrap().next().is_some(),
        "占位行指向的资产必须真的存在"
    );
    assert!(
        msgs.iter().all(|m| m.parts.iter().all(|p| !matches!(
            p,
            ContentPart::Image {
                source: ImageSource::InlineBase64 { .. },
                ..
            }
        ))),
        "压缩后不该有任何 inline base64 残留在历史里"
    );

    // ⑦ 压缩后的上下文仍然认得「这是第几轮、不能越俎代庖」：摘要头固定带标记与 id。
    assert!(summary.contains(&format!("compaction_id={}", out.compaction_id)));
    assert!(
        summary.contains("do not redo completed work"),
        "摘要必须明说不重做已完成的事"
    );
}

#[tokio::test]
async fn golden_session_survives_a_second_compaction() {
    // 第二次折叠必须吸收第一条摘要，而不是让摘要层层叠起来（INV-2 的长会话形态）。
    let dir = tempfile::tempdir().unwrap();
    let mut msgs = golden_session();
    let cfg = golden_cfg();
    let model = FixedSummary::new(SUMMARY);
    let pipeline = CompactionPipeline::new(&cfg).with_workspace(dir.path());
    pipeline
        .compact(
            &model,
            &ModelConfig::direct("mock", "mock", ""),
            &[],
            &mut msgs,
            false,
        )
        .await
        .expect("第一次折叠");

    // 会话继续：再堆几轮进去，撑开新的折叠窗口。
    let extra = golden_session();
    msgs.extend(extra.into_iter().skip(2).take(10));
    let out2 = pipeline
        .compact(
            &model,
            &ModelConfig::direct("mock", "mock", ""),
            &[],
            &mut msgs,
            false,
        )
        .await
        .expect("第二次折叠");

    let summaries = msgs
        .iter()
        .filter(|m| m.content.starts_with(SUMMARY_MARKER))
        .count();
    assert_eq!(summaries, 1, "两次折叠后仍只应有一条摘要");
    assert!(is_paired(&msgs), "第二次压缩也不能破坏 tool 配对");
    assert!(out2.after_tokens < out2.before_tokens);
    // 第二次折叠后锚点不滑走，且新的原文副本也在。
    assert!(msgs[1].content.contains("分块匹配"), "锚点不得滑走");
    let span = dir
        .path()
        .join(".laji")
        .join("compaction")
        .join(format!("{}.json", out2.compaction_id));
    assert!(span.exists(), "第二次折叠也要留原文副本");
}

#[test]
fn golden_session_is_big_enough_to_be_worth_compacting() {
    // 防止有人「优化」fixture 把会话缩到压不动：那时上面两个测试会变成空转。
    let msgs = golden_session();
    assert!(msgs.len() > 24, "golden 会话至少要有 24 条消息");
    assert!(
        estimate_messages_tokens(&msgs) > 5_000,
        "golden 会话估算 token 太少，压缩测试会失去意义"
    );
    // 图片消息必须在折叠区（不在最近 keep_recent_turns 轮的尾部），否则不会被降级。
    let idx = msgs
        .iter()
        .position(|m| !m.parts.is_empty())
        .expect("golden 会话要包含一条图片消息");
    assert!(
        idx < msgs.len() - 12,
        "图片要放在会话前段（当前 idx={idx}）"
    );
}
