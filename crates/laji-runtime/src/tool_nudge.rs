//! Auto 模式首轮无 tool call 时的回灌提示（避免模型只输出文字方案）。

use laji_core::ToolDefinition;

/// Auto 模式在要求使用工具后仍无 tool call 时的 RunError code。
pub const NO_TOOLS_ERROR_CODE: &str = "no_tools";

/// 用户回灌：要求模型用工具读盘/改文件，勿再纯文字作答。
pub const TOOL_USE_NUDGE_MESSAGE: &str = "Use the appropriate tools to perform the requested action and verify the result. Reuse applicable evidence and inspect only missing details. Do not substitute a description for execution.";

/// off-repo / 实时信息类问题：禁止只在正文里追问或臆测，应走 `ask_questions` 或 `web_search`。
pub const OFF_REPO_TOOL_NUDGE_MESSAGE: &str = "This is an off-repository question that needs live facts or a missing user detail. \
Do not clarify only in assistant text. \
If one fact is missing (city, date, model, ticker), call `builtin:ask_questions` with concrete options. \
If you can query live data now (weather, news, prices, market data, scores, schedules, docs), call `builtin:web_search` (and `builtin:web_fetch` on a URL you already have) before answering. \
Never answer a time-sensitive question from memory, and never say you have no web access.";

/// 模型在正文里自称"没有联网能力"时的一次性纠正。
///
/// 触发条件极窄：本轮**确实**提供了联网工具、还没调用过任何工具、且模型在正文里
/// 明说了自己没有联网。这种情况不需要猜意图 —— 它是一次可判定的事实错误。
pub const WEB_AVAILABLE_CORRECTION_MESSAGE: &str = "Correction: this run DOES provide web tools (`builtin:web_search`, plus `builtin:web_fetch` for a URL you already have). \
Do not tell the user you have no web access, cannot browse, or that your knowledge is frozen. \
Call `builtin:web_search` now for the live facts this question needs, then answer from what you retrieved.";

/// Only backstop clear commands. Ambiguous requests still have full tool access.
pub fn should_nudge_tool_use(prompt: &str) -> bool {
    let lower = prompt.trim().to_lowercase();
    let p = lower.as_str();
    if p.lines().next().is_some_and(|line| line.contains(['?', '？']))
        || [
            "不要",
            "不用",
            "别改",
            "别用",
            "别动",
            "无需",
            "怎么",
            "如何",
            "为什么",
            "是否",
            "吗",
            "能否",
            "建议",
            "讨论",
            "解释",
            "示例",
            "给方案",
            "只说",
            "有什么",
            "有何",
            "don't ",
            "do not ",
            "without ",
            "example",
            "explain ",
        ]
        .iter()
        .any(|word| p.contains(word))
    {
        return false;
    }

    let command = p.strip_prefix("please ").unwrap_or(p).trim_start();
    if [
        "fix ",
        "implement ",
        "refactor ",
        "edit ",
        "write to ",
        "create file ",
        "create a file ",
        "add tests ",
        "apply patch ",
        "run tests",
        "run the tests",
        "grep ",
        "read_file ",
        "use tools ",
        "use the tools ",
    ]
    .iter()
    .any(|verb| command.starts_with(verb))
    {
        return true;
    }

    let command = p.strip_prefix('请').unwrap_or(p).trim_start();
    let command = command.strip_prefix("帮我").unwrap_or(command).trim_start();
    [
        "用工具",
        "使用工具",
        "修复",
        "修改",
        "重构",
        "实现",
        "添加",
        "新增",
        "写个功能",
        "写一个功能",
        "写入",
        "创建文件",
        "运行测试",
        "执行测试",
        "改一下",
        "改成",
    ]
    .iter()
    .any(|verb| command.starts_with(verb))
}

/// 需要「实时外部事实」的信号词（中英）。
///
/// 词表刻意覆盖**全部会随现实过期的答案面**，而不是只有天气/新闻/股价：
/// 行情与估值（用户实测踩坑的那次问的是「DCF + 可比公司估值 + 目标价」）、财经数据、
/// 赛事比分、出行时刻、政策与办事口径、商品报价与选型、版本与官方文档，
/// 以及任何带时间锚点（今天 / 最新 / 目前）的问题。
///
/// 只在 Chat 面（`zero_tool_surface`）首轮无 tool call 时生效，因此误判的代价
/// 是多一轮"你可以用 web_search"的提醒，而不是错误答案。
const LIVE_FACT_NEEDLES: &[&str] = &[
    // 天气 / 环境
    "天气",
    "气温",
    "温度",
    "降雨",
    "下雨",
    "下雪",
    "台风",
    "雾霾",
    "空气质量",
    "紫外线",
    "weather",
    "forecast",
    // 新闻 / 时事 / 发布
    "新闻",
    "头条",
    "热搜",
    "热点",
    "时事",
    "突发",
    "发布会",
    "官宣",
    "声明",
    "通告",
    "news",
    "headline",
    "announcement",
    // 市场 / 财经 / 估值
    "股价",
    "行情",
    "涨跌",
    "涨停",
    "跌停",
    "收盘",
    "开盘",
    "市值",
    "市盈率",
    "市净率",
    "财报",
    "业绩",
    "研报",
    "目标价",
    "估值",
    "dcf",
    "可比公司",
    "分红",
    "除权",
    "新股",
    "ipo",
    "概念股",
    "板块",
    "大盘",
    "指数",
    "成交额",
    "北向",
    "主力资金",
    "机构评级",
    "增持",
    "减持",
    "stock",
    "valuation",
    "market cap",
    // 基金 / 固收 / 汇率 / 大宗
    "基金",
    "净值",
    "etf",
    "债券",
    "国债",
    "利率",
    "lpr",
    "房贷",
    "汇率",
    "外汇",
    "美元",
    "人民币",
    "黄金",
    "原油",
    "大宗商品",
    "比特币",
    "加密货币",
    "币价",
    "期货",
    "期权",
    "exchange rate",
    "oil price",
    // 体育 / 娱乐
    "比分",
    "赛程",
    "战绩",
    "积分榜",
    "赔率",
    "伤病",
    "票房",
    "排片",
    "收视",
    "演唱会",
    "score",
    "schedule",
    // 出行 / 位置 / 生活
    "航班",
    "机票",
    "火车",
    "高铁",
    "动车",
    "地铁",
    "公交",
    "路况",
    "堵车",
    "限行",
    "酒店",
    "民宿",
    "景点",
    "签证",
    "攻略",
    "路线",
    "距离",
    "导航",
    "油价",
    "flight",
    "hotel",
    // 政策 / 办事 / 教育
    "政策",
    "法规",
    "规定",
    "通知",
    "招投标",
    "中标",
    "补贴",
    "社保",
    "公积金",
    "医保",
    "招生",
    "分数线",
    "报名",
    "考纲",
    // 商品 / 选型 / 消费
    "价格",
    "报价",
    "多少钱",
    "优惠",
    "折扣",
    "促销",
    "降价",
    "涨价",
    "评测",
    "测评",
    "评分",
    "排行榜",
    "销量",
    "参数",
    "配置",
    "型号",
    "发售",
    "开售",
    "库存",
    // 文档 / 版本 / 官方事实
    "官网",
    "官方文档",
    "api 文档",
    "api文档",
    "教程",
    "用法",
    "安装步骤",
    "下载地址",
    "版本号",
    "更新日志",
    "changelog",
    "release notes",
    // 时间锚点：答案会过期
    "实时",
    "最新",
    "目前",
    "现在",
    "今天",
    "今日",
    "昨天",
    "昨日",
    "明天",
    "本周",
    "上周",
    "本月",
    "上月",
    "今年",
    "近期",
    "刚刚",
];

/// 天气 / 新闻 / 行情等需要联网或缺参澄清的 off-repo 提示。
pub fn should_nudge_off_repo_tools(prompt: &str) -> bool {
    let p = prompt.to_lowercase();
    if LIVE_FACT_NEEDLES.iter().any(|n| p.contains(n)) {
        return true;
    }
    // 用户直接贴了链接：必须抓取，不能凭记忆描述那个页面。
    has_url_like(&p)
}

/// 裸域名 / URL 识别。TLD 之后必须是分隔符或结尾，避免 `.ai` 命中 `.air` 之类。
fn has_url_like(p: &str) -> bool {
    if p.contains("http://") || p.contains("https://") || p.contains("www.") {
        return true;
    }
    const TLDS: &[&str] = &[
        ".com", ".cn", ".org", ".net", ".io", ".dev", ".gov", ".edu", ".me", ".ai", ".co", ".app",
    ];
    for tld in TLDS {
        let mut from = 0usize;
        while let Some(rel) = p[from..].find(tld) {
            let end = from + rel + tld.len();
            let boundary_ok = match p[end..].chars().next() {
                None => true,
                Some(c) => !c.is_ascii_alphanumeric(),
            };
            if boundary_ok {
                return true;
            }
            from = end;
        }
    }
    false
}

/// 本轮是否真的提供了联网工具。纠正与提示都以此为前提，避免提示自己变成假话。
pub fn has_web_tools(tools: &[ToolDefinition]) -> bool {
    tools
        .iter()
        .any(|t| t.name == "builtin:web_search" || t.name == "builtin:web_fetch")
}

/// 模型在正文里自称"没有联网 / 无法浏览 / 知识已冻结"。
///
/// 这是用户实测到的那次故障的直接判据：工具表里有 `builtin:web_search`，
/// 模型却回答"我没有联网工具"。
pub fn claims_no_web_access(text: &str) -> bool {
    let t = text.to_lowercase();
    const ZH: &[&str] = &[
        "没有联网",
        "无法联网",
        "不能联网",
        "无联网",
        "不具备联网",
        "不支持联网",
        "没有网络访问",
        "无法访问网络",
        "不能访问互联网",
        "无法访问互联网",
        "无法上网",
        "不能上网",
        "无法浏览网页",
        "不能浏览网页",
        "没有浏览工具",
        "无法打开网页",
        "不知道如何联网",
        "没有实时数据",
        "无法获取实时",
        "不能获取实时",
        "无法查询实时",
        "知识截止",
        "训练数据截止",
        "知识库截止",
    ];
    const EN: &[&str] = &[
        "no web access",
        "no internet access",
        "cannot access the internet",
        "can't access the internet",
        "don't have web",
        "do not have web",
        "no web search",
        "don't have access to the internet",
        "cannot browse",
        "can't browse",
        "unable to browse",
        "no browsing",
        "cannot search the web",
        "can't search the web",
        "no internet connection",
        "knowledge cutoff",
        "training data cutoff",
        "no real-time",
        "cannot fetch the web",
    ];
    ZH.iter().any(|n| t.contains(n)) || EN.iter().any(|n| t.contains(n))
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ToolKind;

    fn tool(name: &str) -> ToolDefinition {
        ToolDefinition {
            name: name.into(),
            description: String::new(),
            parameters_schema: serde_json::json!({}),
            kind: ToolKind::ReadOnly,
        }
    }

    #[test]
    fn nudge_on_implementation_prompts() {
        assert!(should_nudge_tool_use("帮我写个功能，导出子网格的数据"));
        assert!(should_nudge_tool_use("fix the primary key duplicate bug"));
        assert!(!should_nudge_tool_use("what does this repo do?"));
    }

    #[test]
    fn questions_and_constraints_allow_text_only_answers() {
        for prompt in [
            "这个接口设计合理吗？",
            "先别改代码，讨论一下",
            "Rust 怎么实现异步的",
            "修改以后为什么这么快",
            "实现这个功能需要多久？",
            "写一首诗",
            "What tool should I use to fix this bug?",
            "Explain how to add exports",
            "Please fix this without editing anything",
            "address lookup",
            "toolchain",
        ] {
            assert!(!should_nudge_tool_use(prompt), "{prompt}");
        }
    }

    #[test]
    fn nudge_on_tool_explicit_prompts() {
        assert!(should_nudge_tool_use("请帮我修复登录失败"));
        assert!(should_nudge_tool_use("Please refactor the parser"));
        assert!(should_nudge_tool_use("修复识别错误\n日志如下：unknown?"));
        assert!(should_nudge_tool_use("请用工具完成，读取 webview/src/a.ts"));
        assert!(should_nudge_tool_use("grep activity-stream-cursor in src"));
    }

    #[test]
    fn nudge_off_repo_weather() {
        assert!(should_nudge_off_repo_tools("今天天气咋样"));
        assert!(!should_nudge_off_repo_tools("fix the login bug"));
    }

    /// 用户实测漏网的那一轮原文（照抄会话 `d55ca1c3…` 的首条 user 消息）。
    /// 旧词表里一个都不匹配，导致纠正提示从未注入。
    #[test]
    fn nudge_covers_the_valuation_prompt_that_slipped_through() {
        assert!(should_nudge_off_repo_tools(
            "用 DCF 和可比公司估值算一个目标价区间  长电科技"
        ));
    }

    /// 词表要覆盖的不只是行情与新闻 —— 出行、赛事、政策、选型、版本都算。
    #[test]
    fn nudge_covers_more_than_prices_and_news() {
        for p in [
            "明天北京到大连的高铁还有票吗",
            "欧冠昨晚比分多少",
            "今年的公积金提取新规定是什么",
            "换手机，iPhone 17 和 Mate 80 参数对比",
            "这个库最新版改了什么",
            "帮我看看这个页面讲了什么 https://example.com/docs",
            "example.org 的报价是多少",
        ] {
            assert!(should_nudge_off_repo_tools(p), "漏网: {p}");
        }
    }

    /// 纯概念题不该被误判（答它不需要联网）。
    #[test]
    fn nudge_skips_pure_concept_questions() {
        for p in [
            "什么是 CAP 定理",
            "解释一下 Redis 的持久化",
            "帮我梳理 MCP 系统架构",
        ] {
            assert!(!should_nudge_off_repo_tools(p), "误判: {p}");
        }
        // `.ai` 不能命中 `clean.air`（TLD 后面必须是分隔符或结尾）。
        assert!(!should_nudge_off_repo_tools("把 clean.air 这个词解释一下"));
    }

    #[test]
    fn url_detection() {
        assert!(has_url_like("看看 https://docs.rs/tokio/latest/tokio/"));
        assert!(has_url_like("www.baidu.com"));
        assert!(has_url_like("打开 example.cn/path 谢谢"));
        assert!(!has_url_like("把 config.toml 改成 toml 格式"));
        assert!(!has_url_like("clean.air"));
    }

    #[test]
    fn web_tool_detection() {
        assert!(has_web_tools(&[tool("builtin:web_search")]));
        assert!(has_web_tools(&[tool("builtin:web_fetch")]));
        assert!(!has_web_tools(&[tool("builtin:read_file")]));
        assert!(!has_web_tools(&[]));
    }

    /// 这次故障的原文判据：工具表里有 web_search，模型却说没有联网工具。
    #[test]
    fn detects_denial_of_web_access() {
        for t in [
            "抱歉，我这边没有联网工具，无法查询实时股价。",
            "我没有实时数据，只能给出原理层面的说明。",
            "我无法浏览网页，也没有搜索能力。",
            "我的知识截止到 2024 年，最新情况无法确认。",
            "I don't have web access in this session.",
            "I can't browse the internet, so I can't verify this.",
        ] {
            assert!(claims_no_web_access(t), "未识别: {t}");
        }
        for t in [
            "长电科技今日收盘 32.10 元，涨 1.2%。",
            "A 股主板股票列表如下：",
            "我这就去联网查一下最新行情。",
        ] {
            assert!(!claims_no_web_access(t), "误判: {t}");
        }
    }
}
