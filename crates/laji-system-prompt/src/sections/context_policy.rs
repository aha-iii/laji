use laji_core::ToolDefinition;

/// Code 面上的 off-repo 问题：没有仓库可查，实时事实走联网工具。
///
/// 场景举例刻意写全（不只天气/新闻）：这份清单是模型在 Code 面判断"该不该查"的
/// 唯一依据，写少了就等于让它凭记忆答行情、比分、政策、版本号。
pub const OFF_REPO: &str = r#"# Off-repository questions (no repo tools)
- The user's latest message appears unrelated to this codebase.
- Answer directly in text. Do NOT call `builtin:read_file`, `builtin:grep`, `builtin:list_dir`, or `builtin:run_terminal` to substitute for general knowledge or live facts.
- You MAY still call `builtin:ask_questions` when the user wants preferences clarified.
- Anything whose answer changes over time is a live fact: weather, news, prices and market data, valuations, scores, schedules, releases, version and API docs, policies. Use `builtin:web_search`, then `builtin:web_fetch` on a URL you already have; do not answer it from memory and do not search the repository.
"#;

pub const LAZY: &str = r#"# Context policy (lazy)
- The host does not pre-inject repository maps or code snippets (there is no code index). Use `builtin:grep`, `builtin:glob`, `builtin:list_dir`, and `builtin:read_file` to load what you need.
- Locate before reading: search with `builtin:grep` or `builtin:glob` first, then read only the relevant line range (`offset`/`limit`) instead of dumping whole large files; do not re-read unchanged lines.
- Laji rules live in `<workspace>/.laji/rules/*.{md,mdc}`; skills in `<workspace>/.laji/skills/*/SKILL.md`. Nothing under `.cursor/` is loaded here — read those files directly if you need full text.
- Batch independent read-only tool calls in parallel on the first investigation turn.
"#;

/// Chat 面（无仓库工具）的联网工具说明段。
///
/// 存在理由（2026-10-03 实测缺陷）：Chat 面从不加载 `# Available tools`
/// （`builtin:tool_inventory` 的 `applies()` 是 `is_code`），而 `[context] slim_tool_schema`
/// 默认 true 会把非白名单 builtin 的 description 置空 —— 模型只看到一个光秃秃的
/// `builtin:web_search` 名字。它于是把 `# Role` 里那句"别以为有联网工具"当成结论，
/// 回答"我没有联网工具"。
///
/// 本段只点名**本轮真实存在**的联网工具；一个都不存在时返回 `None`，
/// 因此这段话永远不会与事实相反。
pub fn chat_tools_section(tools: &[ToolDefinition]) -> Option<String> {
    let web: Vec<&str> = tools
        .iter()
        .map(|t| t.name.as_str())
        .filter(|n| is_web_tool(n))
        .collect();
    if web.is_empty() {
        return None;
    }
    let list = web
        .iter()
        .map(|n| format!("`{n}`"))
        .collect::<Vec<_>>()
        .join(", ");

    let mut s = String::from("# Web access in this session\n");
    s.push_str(&format!(
        "- This run provides web tools: {list}. You are not offline — never tell the user you \
         have no web access, cannot browse, or that your knowledge is frozen.\n"
    ));
    s.push_str(
        "- Anything whose answer changes over time — weather, news, prices and market data, \
         valuations, scores, schedules, releases, version and API docs, policies — must come \
         from a `builtin:web_search` result retrieved in this run, not from memory.\n",
    );
    s.push_str(
        "- Use `builtin:web_search` for a topic; when you already have a URL, fetch that URL \
         directly instead of searching for it.\n",
    );
    s.push_str(
        "- If an input the answer depends on is missing (city, date, ticker, model), ask with \
         `builtin:ask_questions` rather than guessing.",
    );
    Some(s)
}

fn is_web_tool(name: &str) -> bool {
    matches!(name, "builtin:web_search" | "builtin:web_fetch")
        || name.starts_with("builtin:browser_")
}
