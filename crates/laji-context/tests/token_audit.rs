//! 首轮 context token 审计（integration test，可 `--nocapture` 查看输出）。
//! `cargo test -p laji-context token_audit -- --nocapture`

use laji_context::{
    build_initial_messages, estimate_messages_tokens, rules, slim_tool_definitions,
    split_envelope_layers, ContextBudget, ContextHints, ContextSources, PromptOptions,
};
use laji_core::ContextSection;
use laji_tools::ToolRegistry;
use std::path::Path;

fn est_chars(s: &str) -> u32 {
    (s.len() as u32).div_ceil(4)
}

#[test]
fn token_audit_waf_workspace_defaults() {
    let ws = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .expect("waf monorepo root")
        .to_path_buf();

    let section = ContextSection::default();
    let budget = ContextBudget::from_section(&section);
    let registry = ToolRegistry::builtin();
    let tools = registry.definitions();
    let ask_tools = registry.lazy_ask_surface().definitions();
    let slim_ask_tools = slim_tool_definitions(&ask_tools);
    fn est_tool_schema_chars(defs: &[laji_core::ToolDefinition]) -> usize {
        defs.iter()
            .map(|t| {
                t.name.len() + t.description.len() + t.parameters_schema.to_string().len() + 32
            })
            .sum()
    }
    let tool_json_chars = est_tool_schema_chars(&tools);
    let ask_tool_json_chars = est_tool_schema_chars(&ask_tools);
    let slim_ask_tool_json_chars = est_tool_schema_chars(&slim_ask_tools);

    let hints = ContextHints {
        open_files: vec!["Nerve-agent/crates/laji-context/src/lib.rs".into()],
        ui_locale: "zh-CN".into(),
        ..Default::default()
    };
    let sources = ContextSources::default();
    let opts = PromptOptions::default();
    let user_prompt = "排查一下 context 为什么 token 消耗很高";

    let msgs = build_initial_messages(
        &ws,
        user_prompt,
        &hints,
        &tools,
        &[],
        &budget,
        &sources,
        &opts,
    );
    let (static_t, dynamic_t, history_t) = split_envelope_layers(&msgs);
    let msg_tokens = estimate_messages_tokens(&msgs);

    println!("\n=== Laji token audit (waf, lazy defaults, no index/history) ===");
    println!("workspace: {}", ws.display());
    println!(
        "config: total={} rules={} repo_map={} snippets={} session_memory={}",
        section.total_tokens,
        section.rules_tokens,
        section.repo_map_tokens,
        section.snippets_tokens,
        section.session_memory_tokens
    );
    println!("\n[messages — meter 口径，不含 tool schema]");
    println!("  static_prefix_tokens:   {static_t}");
    println!("  dynamic_context_tokens: {dynamic_t}");
    println!("  history_tokens:         {history_t}");
    println!("  messages_total:         {msg_tokens}");
    println!("\n[tools — 每轮 chat_stream 额外发送]");
    println!("  tool_count (full):      {}", tools.len());
    let tool_est = (tool_json_chars as u32).div_ceil(4);
    println!("  tool_defs_est (full):   {tool_est}");
    println!("  tool_count (lazy Ask):  {}", ask_tools.len());
    let ask_tool_est = (ask_tool_json_chars as u32).div_ceil(4);
    println!("  tool_defs_est (Ask):    {ask_tool_est}");
    let slim_ask_tool_est = (slim_ask_tool_json_chars as u32).div_ceil(4);
    println!("  tool_defs_est (slim):   {slim_ask_tool_est}");
    println!(
        "\n[首轮粗算 — lazy Ask + slim schema] messages + tools ≈ {}",
        msg_tokens + slim_ask_tool_est
    );

    let rule_opts = rules::RulesLoadOptions {
        mode: section.injection_mode,
        seed_paths: &hints.rule_seed_paths(),
    };
    if let Some(rules_text) = rules::load_rules_with_options(&ws, budget.rules_chars, rule_opts) {
        println!("\n[L0 rules → 在 system/static 段]");
        println!("  rules_chars: {}", rules_text.len());
        println!("  rules_est_tokens: {}", est_chars(&rules_text));
        println!("  rules_budget_tokens: {}", section.rules_tokens);
    } else {
        println!("\n[L0 rules] (none — lazy mode, no glob match / no root AGENTS.md)");
    }

    println!("\n[injection_mode = {:?}]", section.injection_mode);
    println!("  lazy: no auto repo_map/snippets/session_memory unless @ explicit");

    for (i, m) in msgs.iter().enumerate() {
        let t = est_chars(&m.content);
        let preview: String = m
            .content
            .chars()
            .take(80)
            .collect::<String>()
            .replace('\n', "\\n");
        println!("[msg {i}] {:?} ~{t} tok | {preview}…", m.role);
    }

    assert!(msg_tokens > 0);
}
