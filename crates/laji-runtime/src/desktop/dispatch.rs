//! Only exact, bounded browser operations may bypass the planning round.
//! All still run under ToolExec and are bound to the observed foreground window.
use super::{FrameGeometry, StreamAction};
use laji_core::ModelConfig;

pub(super) fn planner_config(model:&ModelConfig) -> ModelConfig {
    let mut cfg = super::decision::quick_config(model.clone());
    // Leave room for gateways that ignore the disabled thinking hint.
    cfg.max_output_tokens = if super::evidence::eligible(model) { 2048 } else { 4096 };
    cfg
}

pub(crate) fn fast_profile<'a>(
    profiles: &'a [ModelConfig],
    primary: &ModelConfig,
) -> Option<&'a ModelConfig> {
    if let Some(p) = profiles.iter().find(|p| p.profile == "desktop-fast") {
        // Never silently substitute another provider for an explicit selection.
        return Some(p);
    }
    // A manually selected model stays pinned. Only the same configured Auto
    // endpoint and credential set may supply a fast sibling.
    if !primary.profile.starts_with("auto-") || !primary.supports_vision
        || primary.base_url.is_empty() || super::evidence::eligible(primary) {
        return None;
    }
    fastest_sibling(profiles, primary)
}

pub(super) fn fastest_sibling<'a>(profiles: &'a [ModelConfig], primary: &ModelConfig) -> Option<&'a ModelConfig> {
    profiles.iter().filter(|p| sibling(p, primary))
        .filter_map(|p| super::evidence::fast_median(p).map(|ms| (ms, p)))
        .min_by_key(|(ms, _)| *ms)
        .map(|(_, p)| p)
}

pub(super) fn sibling(candidate:&ModelConfig, primary:&ModelConfig) -> bool {
    primary.profile.starts_with("auto-") && !primary.base_url.is_empty() && primary.supports_vision
        && candidate.profile.starts_with("auto-") && candidate.supports_vision
        && candidate.model_id != primary.model_id
        && candidate.provider == primary.provider && candidate.base_url == primary.base_url
        && candidate.api_key == primary.api_key && candidate.api_key_env == primary.api_key_env
        && candidate.api_key_required == primary.api_key_required
        && candidate.extra_headers == primary.extra_headers
}

pub(super) fn browser_action(goal: &str, app: Option<&str>, frame: &FrameGeometry) -> Option<(StreamAction, u32)> {
    if !frame.frontmost || frame.window? <= 0 || frame.pid? <= 0 { return None; }
    let aliases: &[&str] = match app.unwrap_or(&frame.app).to_ascii_lowercase().as_str() {
        "google chrome" | "chrome" => &["google chrome", "chrome", "谷歌浏览器"],
        "msedge" | "edge" | "microsoft edge" if cfg!(windows) => &["microsoft edge", "edge", "msedge"],
        _ => return None,
    };
    if !aliases.iter().any(|name| name.eq_ignore_ascii_case(&frame.app)) { return None; }
    let mut text = goal.trim();
    for prefix in ["请", "帮我", "在", "用"] {
        if let Some(t) = text.strip_prefix(prefix) { text = t.trim_start(); }
    }
    if let Some(rest) = text.strip_prefix("打开") {
        if aliases.iter().any(|a| rest.trim_start().to_ascii_lowercase().starts_with(a)) {
            text = rest.trim_start();
        }
    }
    let lower = text.to_ascii_lowercase();
    if let Some(name) = aliases.iter().find(|name| lower.starts_with(**name)) {
        text = text[name.len()..].trim_start();
    }
    let page_text = text.trim_end_matches('。').trim();
    for (patterns, key) in [
        (["向下翻", "下翻", "向下滚动"], "pagedown"),
        (["向上翻", "上翻", "向上滚动"], "pageup"),
    ] {
        if let Some(count) = patterns.iter().find_map(|p| page_text.strip_prefix(p))
            .and_then(|rest| rest.strip_suffix('页'))
        {
            let n = match count.trim() {
                "一" | "1" => 1,
                "二" | "两" | "2" => 2,
                "三" | "3" => 3,
                "四" | "4" => 4,
                _ => return None,
            };
            if frame.revision.is_none() && n > 1 { return None; }
            return Some((StreamAction::Key(key.into()), n));
        }
    }
    match text {
        "按 PageDown" => Some((StreamAction::Key("pagedown".into()), 1)),
        "按 PageUp" => Some((StreamAction::Key("pageup".into()), 1)),
        _ => {
            // A literal address-bar instruction with an explicit Return is one
            // native navigation. Never append Return to an input-only request.
            let raw = if let Some(address) = ["地址栏输入", "的地址栏输入", "地址栏里输入", "在地址栏输入"]
                .iter().find_map(|prefix| page_text.strip_prefix(prefix))
            {
                let address = ["并按回车", "并回车", "然后按回车", "，按回车", "，回车"]
                    .iter().find_map(|suffix| address.strip_suffix(suffix))?.trim();
                address.strip_prefix('「').and_then(|s| s.strip_suffix('」')).unwrap_or(address)
            } else {
                ["访问", "打开", "导航到"].iter().find_map(|p| page_text.strip_prefix(p))?.trim()
            };
            if !raw.is_ascii() || raw.len() > 1024 || raw.contains(['\\', '"', '<', '>', '`'])
                || raw.bytes().any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
                || !(raw.starts_with("https://") || raw.starts_with("http://")) { return None; }
            let url = url::Url::parse(raw).ok()?;
            if url.host().is_none() || !url.username().is_empty() || url.password().is_some() { return None; }
            Some((StreamAction::Navigate(raw.to_owned()), 1))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn auto_never_moves_screen_data_to_another_endpoint() {
        let mut primary = ModelConfig::direct("test", "large", "https://host.invalid");
        primary.profile = "auto-large".into();
        primary.supports_vision = true;
        let mut fast = primary.clone();
        fast.profile = "auto-small".into();
        fast.model_id = "example-flash".into();
        let mut other = fast.clone();
        other.base_url.push_str("/other");
        assert!(fast_profile(&[other], &primary).is_none());
        assert!(fast_profile(&[fast.clone()], &primary).is_none()); // name alone never qualifies
        primary.profile = "manual".into();
        assert!(fast_profile(&[fast.clone()], &primary).is_none());
        fast.profile = "desktop-fast".into();
        assert!(fast_profile(&[fast], &primary).is_some());
    }

    #[test]
    fn auto_ranks_qualified_siblings_by_measurement() {
        let mut primary = ModelConfig::direct("test", "primary", "https://rank.invalid");
        primary.profile = "auto-primary".into();
        primary.supports_vision = true;
        let mut profiles = Vec::new();
        for (name, ms) in [("flash", 700), ("other", 220), ("slow", 900)] {
            let mut cfg = primary.clone();
            cfg.model_id = name.into();
            cfg.profile = format!("auto-{name}");
            super::super::evidence::calibrated(&cfg, vec![ms, ms, ms]);
            profiles.push(cfg);
        }
        assert_eq!(fast_profile(&profiles, &primary).unwrap().model_id, "other");
        profiles[1].adapter.desktop_reasoning = Some(vec![]);
        assert_eq!(fast_profile(&profiles, &primary).unwrap().model_id, "flash");
        primary.profile = "manual".into();
        assert!(fast_profile(&profiles, &primary).is_none());
    }

    #[test]
    fn local_match_requires_exact_intent_and_target() {
        let mut f = FrameGeometry { app: "chrome".into(), pid: Some(2), window: Some(3),
            frontmost: true, ..Default::default() };
        let action = |g| browser_action(g, Some("Google Chrome"), &f);
        assert!(matches!(action("在 Chrome 打开 https://example.org/A"), Some((StreamAction::Navigate(_), 1))));
        assert!(matches!(action("Chrome 向下翻一页"), Some((StreamAction::Key(_), 1))));
        assert!(matches!(action("在 Chrome 地址栏输入「https://example.org/A」并按回车。"),
            Some((StreamAction::Navigate(url), 1)) if url == "https://example.org/A"));
        assert!(action("在 Chrome 地址栏输入 https://example.org/").is_none());
        assert!(action("在 Chrome 地址栏输入 https://example.org/，不要按回车").is_none());
        assert!(action("在 Chrome 地址栏输入 https://example.org/ 并回车后发送").is_none());
        for bad in ["不在Chrome向下翻一页", "在 Chrome 向下翻一页再点击", "访问 https://a:b@site/",
                    "访问 file:///tmp", "访问 https://site/ 然后发送", "访问 https://a.com，删除"] {
            assert!(action(bad).is_none(), "{bad}");
        }
        f.frontmost = false;
        assert!(browser_action("向下翻一页", Some("chrome"), &f).is_none());
    }
}

impl super::Observer {
    // Each page requires a fresh, changed observation of the original window.
    pub(super) async fn direct_browser(
        &self, action: StreamAction, count: u32, before: &FrameGeometry,
        sink: &dyn super::DesktopActionSink, deadline: std::time::Instant,
        record: &mut super::evidence::Record,
    ) -> Result<super::DesktopOutcome, String> {
        use super::{DesktopOutcome, DesktopStatus, Duration, json};
        let start = std::time::Instant::now();
        let mut app = Some(before.app.clone());
        sink.progress(action.label().to_owned(), 1, count);
        self.execute_stream_action(&action, &mut app, before, sink).await?;
        tracing::info!(action = action.label(), action_ms = start.elapsed().as_millis() as u64,
            "desktop local action acknowledged");
        let nav = matches!(action, StreamAction::Navigate(_));
        // This capture owns the settle budget on both platforms.
        let mut request = json!({
            "op":"frame", "app":before.app, "max_edge":1024, "include_ui":false,
            "wait_change":true, "settle_ms":40,
            "timeout_ms": if nav { 1200 } else { 350 }
        });
        let mut frame = sink.exec(request.clone()).await?;
        let same_window = |after: &FrameGeometry| after.frontmost && before.window == after.window
            && before.pid == after.pid && before.revision == after.revision;
        let after = FrameGeometry::from_value(&frame);
        let blocked = |msg| Ok(DesktopOutcome::new(DesktopStatus::Blocked, msg));
        if !same_window(&after) {
            return blocked("操作后窗口或控制状态变化，未重发操作。");
        }
        if let StreamAction::Navigate(url) = action {
            let condition = format!("The address bar matches {url} (browser may hide scheme or trailing slash) and the requested page is visibly loaded without error. Do not infer from a typed address alone.");
            sink.progress("核对页面是否已加载".into(), 1, 1);
            let until = deadline.min(std::time::Instant::now() + Duration::from_secs(6));
            for attempt in 0..2 {
                let Some(image) = frame["jpeg"].as_str().filter(|s| !s.is_empty()
                    && s.len().div_ceil(4)*3 <= self.limits.max_bytes_per_image.min(self.limits.max_total_image_bytes))
                else { return blocked("已请求导航，但未获得有效画面。"); };
                let budget = until.saturating_duration_since(std::time::Instant::now());
                if budget.is_zero() { break; }
                match tokio::time::timeout(budget, self.classify(&condition, image.to_owned(), record, 1)).await {
                    Ok(Ok(result)) if result == "READY" =>
                        return Ok(DesktopOutcome::new(DesktopStatus::Completed, "已打开并核对目标页面。")),
                    Ok(Ok(result)) if result == "WAIT" && attempt == 0 && std::time::Instant::now() < until => {
                        request["timeout_ms"] = json!(700);
                        let next = sink.exec(request.clone()).await?;
                        if !same_window(&FrameGeometry::from_value(&next)) || next["jpeg"] == frame["jpeg"] { break; }
                        frame = next;
                    }
                    _ => break,
                }
            }
            return blocked("已输入网址并发送回车，尚未确认页面加载完成。未重复提交。");
        }
        let mut current = after;
        for page in 1..=count {
            if frame["changed"] != true || !before.same_window(&current)
                || current.window_title != before.window_title
                || frame["jpeg"].as_str().map_or(true, str::is_empty)
            {
                return blocked("已发送翻页键，未确认原页面变化，已取消后续翻页。");
            }
            if page == count { break; }
            if std::time::Instant::now() >= deadline {
                return Ok(DesktopOutcome::new(DesktopStatus::BudgetExhausted,
                    format!("已发送 {page} 次翻页键，时间预算用完。")));
            }
            sink.progress(action.label().to_owned(), page+1, count);
            self.execute_stream_action(&action, &mut app, &current, sink).await?;
            frame = sink.exec(request.clone()).await?;
            current = FrameGeometry::from_value(&frame);
        }
        Ok(DesktopOutcome::new(DesktopStatus::Completed,
            format!("已发送 {count} 次翻页键，每次均观察到原窗口画面变化。")))
    }
}
