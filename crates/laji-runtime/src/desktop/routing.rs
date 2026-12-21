//! Direct dispatch is only for explicit desktop requests. An object of the
//! task (email, URL, website name) is not evidence of its target application.
pub(crate) fn extract(prompt: &str) -> Option<(String, Option<&'static str>)> {
    let trimmed = prompt.trim().trim_start_matches("请").trim_start();
    let lower = trimmed.to_ascii_lowercase();
    let rest = ["使用系统内置的", "使用系统内置", "使用内置的", "使用内置", "用内置的", "用内置", "使用", "用", "use "]
        .iter()
        .find_map(|prefix| {
            let body = lower.strip_prefix(prefix)?.trim_start();
            ["computer_use", "computer-use", "computer use", "系统自带的电脑操作"]
                .iter().find_map(|name| body.strip_prefix(name))
        })
        .or_else(|| ["电脑操作：","电脑操作:", "桌面操作：","桌面操作:"]
            .iter().find_map(|prefix| lower.strip_prefix(prefix)))?;
    if rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    let goal = trimmed[trimmed.len()-rest.len()..]
        .trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '，' | ',' | '：' | ':'));
    let normalized = goal.to_ascii_lowercase();
    if goal.is_empty() || ["为什么","怎么实现","原理是什么","解释一下","介绍一下","why ","how does "]
        .iter().any(|q| normalized.contains(q)) {
        return None;
    }
    Some((goal.to_owned(), target(&normalized)))
}

pub(super) fn unnumbered(step: &str) -> &str {
    let digits = step.trim_start_matches(|c:char| c.is_ascii_digit());
    if digits.len() != step.len() {
        if let Some(rest) = digits.strip_prefix(['.', '、', ')']) { return rest.trim_start(); }
    }
    step
}

pub(super) fn target(goal: &str) -> Option<&'static str> {
    let mut first = goal.split(['，', ',', '。', '；', ';', '\n']).next()?.trim();
    if first.ends_with("以下连续任务：") || first.ends_with("以下任务：") {
        first = goal.lines().skip(1).map(str::trim).find(|line|!line.is_empty())?;
    }
    first = unnumbered(first);
    for prefix in ["请", "帮我", "先", "去", "在", "用", "打开", "切换到", "切到", "切回", "回到", "转到", "switch to ", "open ", "in "] {
        if let Some(rest) = first.strip_prefix(prefix) {
            first = rest.trim_start();
        }
    }
    first = first.trim_start_matches(['「','“','"']);
    let matches = |name: &str| first.strip_prefix(name).is_some_and(|tail|
        !tail.starts_with(|c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '@')));
    if matches("系统计算器") || matches("计算器") || matches("calculator") {
        return Some(if cfg!(windows) { "Calculator" } else { "com.apple.calculator" });
    }
    if ["企业微信", "企微", "wxwork", "wecom"].iter().any(|name| matches(name)) {
        return Some(if cfg!(windows) { "wxwork" } else { "com.tencent.WeWorkMac" });
    }
    if ["微信", "wechat"].iter().any(|name| matches(name)) {
        return Some(if cfg!(windows) { "wechat" } else { "com.tencent.xinWeChat" });
    }
    if ["飞书", "feishu", "lark"].iter().any(|name| matches(name)) {
        return Some(if cfg!(windows) { "feishu" } else { "com.electron.lark" });
    }
    if ["钉钉", "dingtalk"].iter().any(|name| matches(name)) {
        return Some(if cfg!(windows) { "dingtalk" } else { "com.alibaba.DingTalkMac" });
    }
    if ["文本编辑器", "文本编辑", "textedit"].iter().any(|name| matches(name)) {
        return Some(if cfg!(windows) { "notepad" } else { "com.apple.TextEdit" });
    }
    if matches("chrome") || matches("google chrome") || matches("谷歌浏览器") {
        return Some(if cfg!(windows) { "chrome" } else { "Google Chrome" });
    }
    if matches("edge") || matches("microsoft edge") || matches("msedge") {
        return Some(if cfg!(windows) { "msedge" } else { "Microsoft Edge" });
    }
    if cfg!(windows) && (matches("notepad") || matches("记事本")) { return Some("notepad"); }
    if cfg!(target_os="macos") && (matches("finder") || matches("访达")) { return Some("Finder"); }
    if cfg!(target_os="macos") && matches("safari") { return Some("Safari"); }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn route_only_the_leading_explicit_app() {
        assert_eq!(extract("使用 computer_use 在企微查邮箱，再打开 Chrome").unwrap().1,
            Some(if cfg!(windows) { "wxwork" } else { "com.tencent.WeWorkMac" }));
        assert_eq!(target("打开文本编辑器，新建一个空白文档"),
            Some(if cfg!(windows) { "notepad" } else { "com.apple.TextEdit" }));
        assert_eq!(target("查邮箱，再打开企业微信"),None);
        assert_eq!(target("wecom.example.org"),None);
        assert_eq!(extract("电脑操作：打开 Edge 浏览器访问 https://example.org").unwrap().1,
            Some(if cfg!(windows) { "msedge" } else { "Microsoft Edge" }));
        assert_eq!(extract("请用内置 computer-use 帮我打开 Chrome").unwrap().0,"帮我打开 Chrome");
        assert_eq!(target("edgecase"),None);
        assert_eq!(target("chrome.com"),None);
        assert!(extract("使用 computer_user 调试").is_none());
        assert!(extract("修改电脑操作：窗口切换").is_none());
    }
}
