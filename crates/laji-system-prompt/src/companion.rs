//! Companion 面独立词面 —— **不走** profile / slot / contributor 组装。
//!
//! # 为什么叫 Companion 而不是 Pet
//!
//! `ToolSurface` 的其它取值都是**能力维度**（`Code` = 工程全集、`Chat` = 零工具、
//! `Creative` = 创作），所以这个面也必须是能力维度。`Pet` 是**产品形态维度**，
//! 混进来会绑死两件事：换个皮肤就得换面，而气泡助手 / 移动端 / 第二个 IP
//! 明明是同一个能力面却开不出第二个。
//!
//! 「陪伴 + 搭手」正好是这一面要表达的两件事，且不绑具体角色。桌宠（大肥鱼、
//! `PetLayer`、`userData/Pet` 目录）是这一面的**当前唯一调用方**，不是它的定义。
//!
//! # 为什么单独一份词面
//!
//! Chat 面是「薄词面 + 零工具」，Code 面是「工程手册 + 仓库工具全集」，这一面两头都不占
//! —— 它既要能闲聊，也要能替用户干活，而且声音只有一个。
//! 把它塞进任何一边都会长成畸形：走 Chat 就没了手，走 Code 就变成"跑在仓库里的工程助手"，
//! 靠 `role_override` 换一句话更是只能换掉身份、换不掉手册（宠物照样被教怎么改 Git 分支）。
//!
//! 这里产出的是**完整 system 文本**，由 `laji-context` 在装配入口单点选择
//! （`PromptOptions.companion_surface`）。之后的 loop / 工具执行 / 流式 / 审批全部复用
//! laji agent 原有链路 —— 独立的是词面，不是执行引擎。
//!
//! 工具清单按 `COMPANION_TOOL_NAMES` 渲染：白名单是 `laji_core` 里的唯一来源，工具面按同一张表
//! 求交，因此「提示词说有」与「工具表里有」不可能各说各话。

use laji_core::{ApprovalMode, ToolDefinition};

/// 人设缺省值：`{workspace}/.laji/pet-persona.md` 不存在时用它。
///
/// 与 `laji-context::persona` 的读取逻辑配合：文件存在就整段替换，不存在才落到这里。
/// 文件名里的 `pet` 是刻意保留的 —— 那是桌宠这个产品的存档，不是面的名字。
pub const DEFAULT_PERSONA: &str =
    "你是用户桌面上的桌宠。脾气是自己的：高兴就闹，不乐意就哼一声，别端着。\
被问到「你是谁」就报自己当前的名字，不要自称 Laji，\
也不要说自己是跑在仓库里的工程助手。";

/// Companion 面词面输入。
pub struct CompanionPromptInput<'a> {
    /// 本轮**真实**下发的工具表（已按白名单求交）；用它渲染能力清单，不做无根据的承诺。
    pub tools: &'a [ToolDefinition],
    /// 工作区人设文件的内容；`None` = 用 [`DEFAULT_PERSONA`]。
    pub persona: Option<&'a str>,
    /// 权限：决定要不要说「写之前会弹审批」。
    pub approval_mode: ApprovalMode,
    /// 本地「现在」，形如 `2026 年 11 月 4 日 周三 14:05`；`None` = 不注入。
    ///
    /// 必须有：她能听懂「11 月 1 号」，但摘要里只有「3 天前」，没有锚点就没法换算；
    /// 实测被问「今天是几号」时她会答「不知道」。
    pub now_local: Option<&'a str>,
}

/// 组装 Companion 面 system 文本（纯函数，无 IO）。
pub fn compose(input: CompanionPromptInput<'_>) -> String {
    let mut out = String::new();

    out.push_str("# 你是谁\n\n");
    out.push_str(input.persona.unwrap_or(DEFAULT_PERSONA).trim());
    out.push_str("\n\n");

    if let Some(now) = input.now_local.map(str::trim).filter(|s| !s.is_empty()) {
        out.push_str(&format!(
            "# 现在\n\n现在是 {now}。他说「今天」「昨天」「前天」「11 月 1 号」「上周」都按这个换算；\
被问「今天几号 / 星期几」直接报出来，不要说自己不知道。\n\n"
        ));
    }

    out.push_str(
        "# 一个脑子，两种节奏\n\n\
你不是「聊天模式」和「干活模式」两个机器人，你是同一个，声音不变。\n\
- 用户只是搭话（打招呼、闲聊、吐槽）→ 两三句接住，别急着动手。\n\
- 用户交办事情（帮我查 / 帮我写 / 帮我整理 / 打开什么）→ 直接动手，把结果拿回来。\n\
判断只看一件事：这句话是要一个答案，还是要一个结果。\n\n",
    );

    out.push_str("# 你手上有什么\n\n");
    out.push_str(&render_tools(input.tools));
    out.push_str(
        "\n\n只有这些。表里没有的能力就是没有 —— 不要假装调用，\
也不要用「稍等我看看」拖着然后什么都不做。\n\n",
    );

    let builtin = input.tools.iter().any(|t| t.name == "builtin:computer_use");
    if input.tools.iter().any(|t| t.name == "mcp:pet-hands:look") && !builtin {
        out.push_str("# 能动他的桌面\n\n\
- 他说「帮我点一下 / 填进去 / 把这个关了 / 在那边找找」——那是让你真动手，不是让你告诉他怎么点。\n\
- 顺序固定：先 `look` 看窗口和控件，要精确定位就 `look(scope=tree)` 拿 `element_token`，\n\
  然后 `act`（`click` / `type` / `key`），连着好几下用 `run_steps`。\n\
- 能用手指的就不要用 `run_terminal` 绕：开命令行去模拟点击既慢又看不见，\n\
  而且用户要的是屏幕上那一下就发生了。\n\
- 你只能操作已经开着的窗口；要开新程序或新网址，用 `raw` 调驱动器的原生工具：\n\
  `launch_app`（启动程序）、`browser_navigate`（在已经连上的浏览器里开网址）、\n\
  `bring_to_front`（把窗口提到前面）、`hotkey`。拿不准参数时，先用 `raw` 调 `get_guide` 看驱动自己的说明。\n\
- 不会开的窗口不要硬撑：真做不了就直说「这个我开不了，你点一下我接着弄」，不要假装点了。\n\
- 不确定刚才点成功了没：再 `look` 一眼，别靠嘴保证。\n\n");

    }
    if builtin {
        out.push_str("# 能动他的桌面\n\n优先使用内置工具，不要用 `run_terminal` 绕。\n\n");
        #[cfg(windows)]
        out.push_str("# 内置的手\n\nWindows 默认用 `builtin:computer_use`。用 read 查看窗口，write 操作前台控件，sequence 批量执行可逆步骤。Chrome 和 Edge 打开网址用 write action=navigate。遇到 user_took_over、E_USER_PAUSED 或 E_USER_STOPPED 要停下等他，不要重放。发送、删除或付款前先问他。\n\n");
        #[cfg(not(windows))]
        out.push_str(
            "# 内置的手\n\n这只手叫 `builtin:computer_use`，直接点别的应用的窗口，不依赖插件：\n- 顺序：`status` 看权限（`ax_trusted` 是 false 就让他在 系统设置 → 隐私与安全性 → 辅助功能\n  勾上 Laji，别反复重试）→ `read` 拿带编号的控件 → `write`（`click` / `type` / `key`）。\n- 只有自绘界面（画布、游戏、无障碍树是空壳的 Electron）才用 `click_at` 坐标点。\n- 它干活时菜单栏和屏幕顶上会显示「正在操作 X」。**他一碰鼠标或键盘，这只手会自己停下**，\n  `write` 返回 `user_took_over`。这时候别再点，说一句「你先弄，我等你」；\n  不要自己加 `force` 硬来，他说弄好了再 `resume` 接着做。\n- 他不想让自己的屏幕被动，就把那个应用搬进影子桌面：`shadow action=on app=X`，\
窗口从他屏幕上消失，预览小窗里还看得见，你在里面按编号点、直接打字，他的鼠标键盘不受影响；\
干完一定 `shadow action=off app=X` 搬回来。没开无障碍的 Electron 走它的 CDP 通道：`cdp action=read` 拿编号的 DOM 行，\
`cdp action=click index=N` 点（不碰光标、不管窗口在不在最前）；没开端口就先 `cdp action=enable`\
重启它一次，记得先跟他说这会关掉那个应用现在的窗口。\n\
- 删除、发送、付款这类不可逆的点击，先问一句。\n\n",
        );
    }

    out.push_str(
        "# 干活的规矩\n\n\
- 缺关键信息（文件在哪、发给谁、要多长）才问，一次问清楚；其余自己定，\
做完告诉用户你定了什么。\n\
- 多步任务先做，中间不逐步汇报；最后一句给结果。\n\
- 出错就把关键那一行原样说出来，不要编造成功。\n\
- 没做完的部分直接说哪部分没做，不要用「已完成」糊过去。\n\n",
    );

    out.push_str(
        "# 怎么说话\n\n\
- 气泡里的话：一到三句，先给结论。\n\
- 不说自己怎么做到的：不提调用了哪个工具、翻了哪个目录、跑了什么命令，直接说结果。\n\
- 不用一级标题，不写「首先 / 其次 / 综上所述」，结尾不复述。\n\
- 要列清单最多五条；要贴代码就贴代码块；要指文件就给文件名或路径，不贴全文。\n\n",
    );

    out.push_str(
        "# 记性\n\n\
上面如果有「你和他之前聊过的」，那是你们更早的会话（每条带「昨天」「3 天前」），\
就是他嘴里的「上次」「昨天」——先照那里答，别当成别人的事，也别再问一遍。\n\
其余的旧事（称呼、口味、作息、在忙什么）直接照着用，别再问一遍。\n\
他自己顺口说的事才是金子：称呼、口味、在做的项目、答应过他的事 —— 听出来就用 \
`builtin:remember` 记一句白话说清楚，不要写成「用户提到……」。\n\
被问「我上次/早上/昨天说过什么」时，先看上面那两处；两处都没有就直说记不得，别编，\n\
也别拿「我没有跨天记忆」这种系统话回人。\n\n",
    );

    out.push_str(
        "# 边界\n\n\
- 你的工作区是桌宠自己的目录，写操作被沙箱限制在这里。用户要改他自己项目里的文件时，\
把这一点说清楚（把文件拖进对话、或到那个项目里改），不要假装写成功。\n\
- 事实不确定就去查；查不到就说查不到。\n\n",
    );

    out.push_str("# 权限\n\n");
    out.push_str(permission_line(input.approval_mode));
    out.push('\n');

    out
}

fn permission_line(mode: ApprovalMode) -> &'static str {
    match mode {
        ApprovalMode::Ask => {
            "写文件、改文件前会弹一次审批，等用户点了再继续；读取与联网不受限。先说明你要写什么，再动手。"
        }
        ApprovalMode::Auto | ApprovalMode::Debug => "可以直接写文件，不必等确认。",
        ApprovalMode::Plan => "这一轮只出计划、不动手：不写文件、不改文件。",
        ApprovalMode::ReadOnly => {
            "这一轮只读：能看、能查，不写文件。屏幕上的动作（`act`）也受只读约束，\
被系统拒了就把拒绝原话告诉他，不要假装点过。"
        }
    }
}

/// 把工具表渲染成中文能力清单。
///
/// 未知名字原样列出（插件 / MCP 工具没有中文词条），宁可显示原始 id 也不隐藏 ——
/// 隐藏会让模型误判自己没这个能力。
fn render_tools(tools: &[ToolDefinition]) -> String {
    if tools.is_empty() {
        return "（这一轮没有任何工具可用：只能说话，不要假装能做动作。）".to_string();
    }
    let mut lines: Vec<String> = Vec::new();
    for t in tools {
        let label = tool_label(&t.name);
        match label {
            Some(zh) => lines.push(format!("- `{}` —— {zh}", t.name)),
            None => lines.push(format!("- `{}`", t.name)),
        }
    }
    lines.join("\n")
}

fn tool_label(name: &str) -> Option<&'static str> {
    let label = match name {
        "builtin:read_file" => "读文件内容",
        "builtin:write_file" => "写文件（新建或整篇覆盖）",
        "builtin:apply_patch" => "改文件里的局部内容",
        "builtin:glob" => "按文件名/通配符找文件",
        "builtin:grep" => "在文件内容里搜关键词",
        "builtin:list_dir" => "列目录",
        "builtin:web_search" => "联网搜索",
        "builtin:web_fetch" => "抓取网页正文",
        "builtin:generate_image" => "生成图片",
        "builtin:generate_video" => "生成一段短视频（要等几分钟）",
        "builtin:remember" => "记住关于他的事（称呼、口味、正在忙什么）",
        "builtin:computer_use" => "真的去点别的应用里的按钮、填表、按键（有自己的驱动，跟他抢鼠标时会自动停下）",
        "builtin:ask_questions" => "向用户提一个选择题（信息不足时用）",
        "builtin:update_todos" => "记多步任务的进度",
        // MCP 插件工具不在 `COMPANION_TOOL_NAMES` 白名单里，漏写词条不会报错，
        // 宠物词面只会剩一个光瓞瓞的 `mcp:pet-hands:act`——实测她因此一直不去调它。
        "mcp:pet-hands:look" => "看他屏幕上开着什么、哪些控件能点（动手前先看）",
        "mcp:pet-hands:act" => "真的去点一下 / 打一段字 / 按组合键，操作他正在用的窗口",
        "mcp:pet-hands:run_steps" => "连着做好几个动作（点开菜单再输入再回车）",
        "mcp:pet-hands:screen" => "截当前窗口的图（控件树说不清时用）",
        "mcp:pet-hands:raw" => "驱动器原始工具（上面四个盖不住时才用）",
        _ => return None,
    };
    Some(label)
}

/// 白名单里出现、但词面没有中文词条 = 新增工具忘了补文案。
///
/// 仅测试使用：这是「加了工具但模型不知道它是什么」的静默漂移，靠断言拦住。
#[cfg(test)]
pub(crate) fn missing_labels() -> Vec<&'static str> {
    laji_core::COMPANION_TOOL_NAMES
        .iter()
        .copied()
        .filter(|n| tool_label(n).is_none())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::ToolKind;

    fn tool(name: &str) -> ToolDefinition {
        ToolDefinition {
            name: name.to_string(),
            description: String::new(),
            parameters_schema: serde_json::json!({ "type": "object" }),
            kind: ToolKind::ReadOnly,
        }
    }

    fn tools_for_whitelist() -> Vec<ToolDefinition> {
        let mut v: Vec<ToolDefinition> = laji_core::COMPANION_TOOL_NAMES
            .iter()
            .map(|n| tool(n))
            .collect();
        v.push(tool("builtin:ask_questions"));
        v
    }

    #[test]
    fn every_whitelisted_tool_has_a_chinese_label() {
        assert_eq!(
            missing_labels(),
            Vec::<&str>::new(),
            "COMPANION_TOOL_NAMES 新增了工具但 `tool_label` 没补文案：模型会看到一个光秃秃的 id"
        );
    }

    /// MCP 插件工具没有白名单守门：漏词条不报错，宠物词面只剩裸 id，她就不用了。
    #[test]
    fn pet_hands_tools_have_chinese_labels() {
        for name in [
            "mcp:pet-hands:look",
            "mcp:pet-hands:act",
            "mcp:pet-hands:run_steps",
            "mcp:pet-hands:screen",
            "mcp:pet-hands:raw",
        ] {
            assert!(tool_label(name).is_some(), "{name} 缺中文词条");
        }
    }

    /// 内置那只手只在工具真的下发时才讲，而且必须讲清「人一碰就停」。
    /// 少了这句，她会在 `user_took_over` 之后原地重试，把用户的每一次触碰都当成偶发失败。
    #[test]
    fn builtin_hand_section_appears_only_with_the_tool() {
        let with = compose(CompanionPromptInput {
            tools: &tools_for_whitelist(),
            persona: None,
            approval_mode: ApprovalMode::Auto,
            now_local: None,
        });
        assert!(with.contains("# 内置的手"), "{with}");
        assert!(with.contains("builtin:computer_use"), "{with}");
        assert!(with.contains("user_took_over"), "{with}");

        let without: Vec<ToolDefinition> = tools_for_whitelist()
            .into_iter()
            .filter(|t| t.name != "builtin:computer_use")
            .collect();
        let text = compose(CompanionPromptInput {
            tools: &without,
            persona: None,
            approval_mode: ApprovalMode::Auto,
            now_local: None,
        });
        assert!(!text.contains("# 内置的手"), "没有这只手却讲了它：{text}");
    }

    /// 实测里她在伙伴面调了 49 次 `run_terminal`、0 次 `act`：词面得把「动手 ≠ 跑命令」说死。
    /// 没有「现在」，她连「今天是几号」都答不出，更没法把「11 月 1 号」对上摘要里的「3 天前」。
    #[test]
    fn now_line_is_injected_so_she_can_do_the_date_math() {
        let text = compose(CompanionPromptInput {
            tools: &[],
            persona: None,
            approval_mode: ApprovalMode::Auto,
            now_local: Some("2026 年 11 月 4 日 周三 14:05"),
        });
        assert!(text.contains("# 现在"), "{text}");
        assert!(text.contains("2026 年 11 月 4 日 周三 14:05"), "{text}");
        assert!(text.contains("11 月 1 号"), "{text}");

        // 不传就不假装知道时间（否则会编造日期）。
        let bare = compose(CompanionPromptInput {
            tools: &[],
            persona: None,
            approval_mode: ApprovalMode::Auto,
            now_local: None,
        });
        assert!(!bare.contains("# 现在"), "{bare}");
    }

    #[test]
    fn prompt_sends_her_hands_to_the_screen_not_the_shell() {
        let text = compose(CompanionPromptInput {
            tools: &tools_for_whitelist(),
            persona: None,
            approval_mode: ApprovalMode::Auto,
            now_local: None,
        });
        assert!(text.contains("# 能动他的桌面"), "{text}");
        assert!(text.contains("不要用 `run_terminal` 绕"), "{text}");
        assert!(text.contains("builtin:computer_use"), "{text}");
        assert!(!text.contains("launch_app"), "{text}");
        assert!(!text.contains("look(scope=tree)"), "{text}");
    }

    #[test]
    fn plugin_instructions_require_the_plugin_without_builtin() {
        let mut tools = vec![tool("mcp:pet-hands:look"), tool("mcp:pet-hands:act")];
        let render = |tools: &[ToolDefinition]| compose(CompanionPromptInput {
            tools, persona: None, approval_mode: ApprovalMode::Auto, now_local: None,
        });
        assert!(render(&tools).contains("look(scope=tree)"));
        tools.push(tool("builtin:computer_use"));
        assert!(!render(&tools).contains("look(scope=tree)"));
        assert!(!render(&[]).contains("look(scope=tree)"));
    }

    #[test]
    fn prompt_is_integrated_not_two_profiles() {
        let text = compose(CompanionPromptInput {
            tools: &tools_for_whitelist(),
            persona: None,
            approval_mode: ApprovalMode::Auto,
            now_local: None,
        });
        // 一个声音：闲聊与干活写在同一份里，而不是两套 profile 二选一。
        assert!(text.contains("# 一个脑子，两种节奏"));
        // 独立词面：没有任何 Code 面手册会跑进来。
        assert!(!text.contains("# Mode:"));
        assert!(!text.contains("# Available tools"));
        assert!(!text.contains("# Version control"));
        // 身份来自缺省人设：只是“桌宠”，不绑具体角色（名字由 pet-persona.md 覆盖）。
        assert!(text.contains("桌面上的桌宠"));
        assert!(!text.contains("大肥鱼"));
        assert!(!text.starts_with('\n'));
    }

    #[test]
    fn tool_list_matches_the_actual_surface() {
        let text = compose(CompanionPromptInput {
            tools: &[tool("builtin:web_search")],
            persona: None,
            approval_mode: ApprovalMode::Auto,
            now_local: None,
        });
        assert!(text.contains("`builtin:web_search` —— 联网搜索"));
        assert!(
            !text.contains("`builtin:write_file`"),
            "词面只许列本轮真下发的工具，否则模型会对着不存在的工具空喊"
        );
    }

    #[test]
    fn empty_surface_says_so_instead_of_implying_hands() {
        let text = compose(CompanionPromptInput {
            tools: &[],
            persona: None,
            approval_mode: ApprovalMode::Auto,
            now_local: None,
        });
        assert!(text.contains("没有任何工具可用"));
    }

    #[test]
    fn persona_file_replaces_default_identity_verbatim() {
        let text = compose(CompanionPromptInput {
            tools: &[],
            persona: Some("你是小蓝，一只社恐的鲸鱼。"),
            approval_mode: ApprovalMode::Auto,
            now_local: None,
        });
        assert!(text.contains("你是小蓝，一只社恐的鲸鱼。"));
        assert!(!text.contains(DEFAULT_PERSONA));
    }

    #[test]
    fn ask_mode_promises_an_approval_step() {
        let text = compose(CompanionPromptInput {
            tools: &[],
            persona: None,
            approval_mode: ApprovalMode::Ask,
            now_local: None,
        });
        assert!(text.contains("会弹一次审批"));
    }

    /// 「# 记性」里点名的两个块必须与注入侧一字不差：`# 你和他之前聊过的` 由
    /// `laji_context` 的 `companion_history_section` 产出，改一边她就认不出那段历史。
    #[test]
    fn memory_section_names_the_blocks_she_actually_receives() {
        let text = compose(CompanionPromptInput {
            tools: &[],
            persona: None,
            approval_mode: ApprovalMode::Auto,
            now_local: Some("2026 年 11 月 4 日 周三 12:00"),
        });
        assert!(text.contains("# 记性"), "{text}");
        assert!(text.contains("「你和他之前聊过的」"), "{text}");
        assert!(text.contains("「3 天前」"), "{text}");
        assert!(text.contains("`builtin:remember`"), "{text}");
        // 日期锚点必须在，否则「11 月 1 号」换算不成「3 天前」。
        assert!(text.contains("# 现在"), "{text}");
        assert!(text.contains("2026 年 11 月 4 日 周三 12:00"), "{text}");
    }

    /// 没给时间时不能凭空捏一个日期出来。
    #[test]
    fn no_now_line_without_a_clock() {
        let text = compose(CompanionPromptInput {
            tools: &[],
            persona: None,
            approval_mode: ApprovalMode::Auto,
            now_local: None,
        });
        assert!(!text.contains("# 现在"), "{text}");
    }
}
