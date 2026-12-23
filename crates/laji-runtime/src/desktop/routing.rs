//! Resolve the starting app only after the model has delegated a desktop goal.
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
        assert_eq!(target("在企微查邮箱，再打开 chrome"),
            Some(if cfg!(windows) { "wxwork" } else { "com.tencent.WeWorkMac" }));
        assert_eq!(target("打开文本编辑器，新建一个空白文档"),
            Some(if cfg!(windows) { "notepad" } else { "com.apple.TextEdit" }));
        assert_eq!(target("查邮箱，再打开企业微信"),None);
        assert_eq!(target("wecom.example.org"),None);
        assert_eq!(target("打开 edge 浏览器访问 https://example.org"),
            Some(if cfg!(windows) { "msedge" } else { "Microsoft Edge" }));
        assert_eq!(target("edgecase"),None);
        assert_eq!(target("chrome.com"),None);
    }
}
