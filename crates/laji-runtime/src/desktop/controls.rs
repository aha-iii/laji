//! Resolve a label only within the current, bounded native AX/UIA summary.
//! Labels are data, never interpreted as command lines.
use super::StreamAction;

struct Control<'a> {
    role: &'a str,
    label: &'a str,
    x: f64,
    y: f64,
}

fn parse(row: &str) -> Option<Control<'_>> {
    let (role, rest) = row.split_once(" \"")?;
    let (label, point) = rest.rsplit_once("\" @ ")?;
    let (x, y) = point.split_once(',')?;
    let coord = |v: &str| v.parse::<f64>().ok().filter(|v| (0.0..=1000.0).contains(v));
    Some(Control { role, label, x: coord(x)?, y: coord(y)? })
}

fn editable(role: &str) -> bool {
    matches!(role, "TextField" | "TextArea" | "SearchField" | "Edit")
}

/// Only recommend actions the local resolver can ground on this frame.
pub(super) fn hint(summary: &str) -> &'static str {
    let mut names = std::collections::HashMap::new();
    for control in summary.lines().filter_map(parse) {
        let counts = names.entry(control.label).or_insert((0, 0));
        counts.0 += 1;
        if editable(control.role) { counts.1 += 1; }
    }
    if names.values().any(|&(_, fields)| fields == 1) {
        ""
    } else if names.values().any(|&(all, _)| all == 1) {
        "FILL unavailable on this frame. Use only visible, verified targets."
    } else {
        "FILL and CLICK_LABEL unavailable on this frame. Use visible coordinates only if unambiguous."
    }
}

fn sensitive(label: &str) -> bool {
    let name = label.trim().to_ascii_lowercase();
    ["发送", "立即发送", "删除", "永久删除", "支付", "付款", "确认付款", "发布", "提交",
     "send", "send now", "delete", "delete permanently", "pay", "pay now", "publish", "submit"]
        .contains(&name.as_str())
}

pub(super) enum Gate {
    Allow(StreamAction),
    Replan,
    Confirm,
}

fn is_send_label(label: &str) -> bool {
    let name = label.trim().to_ascii_lowercase();
    matches!(name.as_str(), "发送" | "立即发送" | "send" | "send now")
}

fn goal_authorizes_send(goal: &str) -> bool {
    let lower = goal.to_ascii_lowercase();
    if ["不要发送", "勿发送", "暂不发送", "不要点发送", "don't send", "do not send"]
        .iter()
        .any(|neg| lower.contains(neg))
    {
        return false;
    }
    ["直接发送", "立即发送", "send directly", "send immediately"]
        .iter()
        .any(|pos| lower.contains(pos))
}

/// Allow a uniquely grounded Send button click only when the task goal
/// explicitly authorizes direct sending. Delete/pay/publish/submit remain gated.
pub(super) fn allow_explicit_send(
    action: &StreamAction,
    summary: &str,
    goal: &str,
) -> Option<StreamAction> {
    if !goal_authorizes_send(goal) {
        return None;
    }
    let controls = || summary.lines().filter_map(parse);
    match action {
        StreamAction::ClickLabel(name) if is_send_label(name) => {
            let mut matches = controls().filter(|c| c.label == name);
            let c = matches.next()?;
            if matches.next().is_some() {
                return None;
            }
            Some(StreamAction::Click { x: c.x, y: c.y, kind: "click_at" })
        }
        StreamAction::Click { x, y, .. } => {
            let hit_sensitive = controls().filter(|c| {
                matches!(c.role, "Button" | "MenuItem" | "Link" | "Hyperlink" | "MenuButton")
                    && (c.x - x).abs() <= 15.0
                    && (c.y - y).abs() <= 15.0
                    && sensitive(c.label)
            });
            let mut saw_send = false;
            for c in hit_sensitive {
                if !is_send_label(c.label) {
                    return None;
                }
                saw_send = true;
            }
            saw_send.then(|| action.clone())
        }
        _ => None,
    }
}

pub(super) fn resolve(action: StreamAction, summary: &str) -> Gate {
    let controls = || summary.lines().filter_map(parse);
    let action = match action {
        StreamAction::Fill { name, value, .. } => {
            if sensitive(&name) { return Gate::Confirm; }
            let mut fields = controls().filter(|c| c.label == name
                && editable(c.role));
            let Some(field) = fields.next() else { return Gate::Replan };
            if fields.next().is_some() { return Gate::Replan; }
            StreamAction::Fill { name, value, point:Some((field.x,field.y)) }
        }
        StreamAction::ClickLabel(name) => {
            if sensitive(&name) { return Gate::Confirm; }
            let mut matches = controls().filter(|c| c.label == name);
            let Some(c) = matches.next() else { return Gate::Replan; };
            if matches.next().is_some() { return Gate::Replan; }
            StreamAction::Click { x: c.x, y: c.y, kind: "click_at" }
        }
        other => other,
    };
    match &action {
        StreamAction::Click { x, y, .. } if controls().any(|c|
            matches!(c.role, "Button" | "MenuItem" | "Link" | "Hyperlink" | "MenuButton")
                && (c.x - x).abs() <= 15.0 && (c.y - y).abs() <= 15.0 && sensitive(c.label)
        ) => Gate::Confirm,
        StreamAction::Key(chord) => {
            let normalized = chord.to_ascii_lowercase().replace(' ', "");
            let keys: Vec<_> = normalized.split('+').collect();
            let has = |opts: &[&str]| keys.iter().any(|k| opts.contains(k));
            if (has(&["ctrl","control","cmd","command","meta"]) && has(&["enter","return"]))
                || (has(&["shift"]) && has(&["delete","del"])) {
                Gate::Confirm
            } else { Gate::Allow(action) }
        }
        _ => Gate::Allow(action),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn grounding_demands_unique_coordinates_and_blocks_sensitive_targets() {
        let by_name = || StreamAction::ClickLabel("联系人".into());
        let row = "Button \"联系人\" @ 543,216";
        assert!(matches!(resolve(by_name(),row), Gate::Allow(StreamAction::Click {x:543.0,y:216.0,..})));
        assert!(matches!(resolve(by_name(), &format!("{row}\n{row}")), Gate::Replan));
        assert!(matches!(resolve(by_name(),"Button \"联系人\" @ NaN,100"), Gate::Replan));
        assert!(matches!(resolve(StreamAction::Click{x:40.0,y:30.0,kind:"click_at"},
            "Button \"发送\" @ 41,29"), Gate::Confirm));
        assert!(matches!(resolve(StreamAction::Key("Cmd+Return".into()),""), Gate::Confirm));
    }

    #[test]
    fn side_effect_and_toggle_buttons_are_single_shot_and_rapid_reclick_is_guarded() {
        let g = super::super::FrameGeometry { pid: Some(10), window: Some(20), ..Default::default() };
        let ui_dl = "Button \"立即下载\" @ 436,901";
        let dl = StreamAction::Click { x: 436.0, y: 901.0, kind: "click_at" };
        let mut limits = ClickLimits::default();
        assert!(!limits.blocked("下载网易云音乐", &g, ui_dl, &dl, true));
        limits.ack("下载网易云音乐", &g, ui_dl, &dl);
        assert!(limits.blocked("下载网易云音乐", &g, ui_dl, &dl, false));

        let ui_mute = "Button \"静音\" @ 630,925";
        let mute = StreamAction::Click { x: 630.0, y: 925.0, kind: "click_at" };
        assert!(!limits.blocked("静音", &g, ui_mute, &mute, true));
        limits.ack("静音", &g, ui_mute, &mute);
        assert!(limits.blocked("静音", &g, ui_mute, &mute, true));

        // Unlabeled rapid re-click within 36px (e.g. (247, 689) -> (276, 689)) when frame changed.
        let c1 = StreamAction::Click { x: 247.0, y: 689.0, kind: "click_at" };
        let c2 = StreamAction::Click { x: 276.0, y: 689.0, kind: "click_at" };
        let other = StreamAction::Click { x: 500.0, y: 689.0, kind: "click_at" };
        limits.ack("下载", &g, "", &c1);
        assert!(limits.blocked("下载", &g, "", &c2, true));
        assert!(!limits.blocked("下载", &g, "", &c2, false));
        assert!(!limits.blocked("下载", &g, "", &other, true));
    }
}

pub(super) fn has_unique(frame:&serde_json::Value, name:&str) -> bool {
    frame["ui_summary"].as_str().unwrap_or_default().lines()
        .filter_map(parse).filter(|item|item.label==name).take(2).count()==1
}

// Accept only a complete literal instruction. No fuzzy matches, replacement or
// implicit submit. The native driver must still verify emptiness and read back.
pub(super) fn literal_fields_for_window<'a>(goal:&'a str, app:&str) -> Option<Vec<(&'a str,&'a str)>> {
    if let Some(fields) = literal_fields(goal) { return Some(fields); }
    let (prefix, fields) = goal.trim().split_once(['，',','])?;
    let app_name = prefix.trim_start_matches("请").strip_prefix('在')?.trim();
    // Exact foreground identity only. Do not discard opening, switch, safety
    // or other instructions in front of a literal field list.
    if app.is_empty() || !(app_name.eq_ignore_ascii_case(app)
        || (app_name.eq_ignore_ascii_case("chrome") && app.eq_ignore_ascii_case("google chrome"))) {
        return None;
    }
    literal_fields(fields)
}

pub(super) fn literal_fields(goal: &str) -> Option<Vec<(&str, &str)>> {
    let input = goal.trim().trim_end_matches('。');
    let mut rest = input.strip_prefix("请").unwrap_or(input).trim();
    let mut fields = Vec::new();
    loop {
        let (name, tail) = rest.strip_prefix("在「")?.split_once("」填写「")?;
        let (value, tail) = tail.split_once('」')?;
        if fields.len() == 5 || fields.iter().any(|(n,_)| *n == name)
            || [name,value].iter().any(|s| s.trim().is_empty() || s.contains(['「','」'])
                || s.chars().any(char::is_control) || s.len() > 512)
            || name.chars().count() >= 48 || value.starts_with('$') { return None; }
        fields.push((name,value));
        if tail.is_empty() { return Some(fields); }
        rest = tail.trim_start().strip_prefix(['，',',','；',';'])?.trim_start();
    }
}

pub(super) fn field_plan(fields: &[(&str,&str)], summary: &str) -> Result<Vec<StreamAction>, Gate> {
    // Resolve the entire plan before dispatch. The native driver rechecks the
    // exact label, PID, window, control revision, field bounds and value per write.
    if fields.iter().any(|(name,_)| sensitive(name)) { return Err(Gate::Confirm); }
    fields.iter().map(|&(name,value)| {
        match resolve(StreamAction::Fill {name:name.into(),value:value.into(),point:None},summary) {
            Gate::Allow(action) => Ok(action),
            denied => Err(denied),
        }
    }).collect()
}

pub(super) fn missing(summary:&str, name:&str) -> bool {
    !summary.lines().filter_map(parse).any(|c| c.label==name)
}

pub(super) fn named_target(goal: &str, summary: &str) -> bool {
    summary.lines().filter_map(parse).any(|c| {
        (editable(c.role) || matches!(c.role,"Button"|"MenuItem"|"Link"|"Hyperlink"|"MenuButton"))
            && c.label.chars().count() >= 2 && goal.contains(c.label)
            && !sensitive(c.label)
            && summary.lines().filter_map(parse).filter(|d| d.label == c.label).take(2).count() == 1
    })
}

// Keep explicit click limits outside the rolling history. A changed status
// line, a WAIT or a model retry must not grant a second click.
#[derive(Default)]
pub(super) struct ClickLimits {
    spent: Vec<(Option<i64>,Option<i64>,String,StreamAction)>,
    counter: Option<(String,u32)>,
    // Requested next observation, never a fabricated prior counter.
    step: Option<(super::FrameGeometry,u32)>,
    // Same-view click deduplication for unlabeled controls (download buttons, mute/play icons,
    // etc.) scoped to (pid, window, window_title) for the whole turn so async UI updates
    // never trigger a second click even after 6+ seconds.
    recent_clicks: Vec<(Option<i64>, Option<i64>, String, f64, f64)>,
}

const CLICK_COOLDOWN_RADIUS: f64 = 36.0;

/// Non-idempotent trigger buttons (download, install, submit, send, etc.) must only be
/// dispatched once per window per turn unless the user explicitly asks to repeat them.
fn is_one_shot_side_effect_label(label: &str) -> bool {
    let lower = label.trim().to_ascii_lowercase();
    if lower.is_empty() { return false; }
    ["下载", "立即下载", "免费下载", "安装", "立即安装", "导出", "提交", "发送", "购买",
     "download", "install", "export", "submit", "send", "purchase", "buy"]
        .iter()
        .any(|kw| lower == *kw || lower.contains(kw))
}

/// Toggle buttons (mute/unmute, play/pause, favorite, fullscreen) undo their own effect
/// if clicked twice in one turn.
fn is_toggle_label(label: &str) -> bool {
    let lower = label.trim().to_ascii_lowercase();
    if lower.is_empty() { return false; }
    ["静音", "取消静音", "播放", "暂停", "收藏", "喜欢", "全屏",
     "mute", "unmute", "play", "pause", "favorite", "like", "fullscreen"]
        .iter()
        .any(|kw| lower == *kw)
}

fn goal_requests_repeat(goal: &str) -> bool {
    let lower = goal.to_ascii_lowercase();
    ["再点", "再下", "重新下", "重下", "重试", "重复", "两次", "2次", "三次", "3次", "twice", "again", "repeat"]
        .iter()
        .any(|kw| lower.contains(kw))
}

// Parse explicit page constraints independently from local execution eligibility.
// An unresolved constraint must never turn into an unrestricted model request.
pub(super) fn review_page(goal: &str) -> Option<(&str, &str)> {
    let scope = goal.trim().strip_prefix('在')?.split_once("先点")?.0;
    let (app, title) = scope.split_once('的')?;
    let title = title.trim().strip_suffix('页')?.trim();
    Some((app.trim(), title))
}

pub(super) fn matches_app(name: &str, app: &str) -> bool {
    name.eq_ignore_ascii_case(app) ||
        (super::completion::is_browser(name) && super::completion::is_browser(app)
            && super::completion::same_app(name,app))
}

// Bound to one run and one window. Each accepted click invalidates the
// rest of its batch, including when the planner chooses the boundary clicks.
pub(super) struct Handoff {
    anchor: super::FrameGeometry,
    pub(super) local_review: bool,
    first: String,
    expected: String,
    finish: Option<(String, String)>,
    target: u32,
    pub(super) phase: Phase,
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Phase {
    First,
    Count(u32),
    FinalRead,
}

impl Handoff {
    // Positive vocabulary for named, read-only reviews. Do not promote an
    // arbitrary label just because it was absent from the sensitive list.
    fn read_only_review(first: &str, verb: &str, finish: Option<&(String, String)>) -> bool {
        const CHECKS: &[&str] = &["核对", "检查", "校验", "复查", "比对"];
        let Some(object) = first.strip_prefix(verb) else { return false };
        let Some((last, status)) = finish else { return false };
        CHECKS.contains(&verb) && matches!(object, "清单" | "文档" | "草稿" | "列表" | "资料" |
            "内容" | "条目" | "记录" | "数据" | "表格" | "文本" | "表单" | "项目" | "字段" | "结果")
            && ["结束", "完成"].iter().any(|end| status == &format!("已{end}")
                && last.strip_prefix(end).is_some_and(|kind| CHECKS.contains(&kind)))
    }

    pub(super) fn boundary_click(&self, ui: &str, remaining: u32) -> Option<(String, StreamAction)> {
        if !self.local_review || remaining == 0 ||
            (self.phase == Phase::First && remaining < self.target + 2) { return None; }
        let label = self.planned_button()?;
        let Gate::Allow(action) = resolve(StreamAction::ClickLabel(label.to_owned()), ui)
            else { return None };
        self.accepts(ui, &action).then(|| (label.to_owned(), action))
    }

    pub(super) fn permits_window(&self, g: &super::FrameGeometry) -> bool {
        self.anchor.same_window(g) && self.anchor.app == g.app && self.anchor.window_title == g.window_title
    }

    pub(super) fn planned_button(&self) -> Option<&str> {
        match self.phase {
            Phase::First => Some(&self.first),
            Phase::Count(n) if n == self.target => self.finish.as_ref().map(|v| v.0.as_str()),
            _ => None,
        }
    }

    pub(super) fn accepts(&self, ui: &str, act: &StreamAction) -> bool {
        let Some(label) = self.planned_button() else { return false };
        matches!(act,StreamAction::Click {kind:"click_at",..}) && button_at(ui,act)==Some(label)
            && ui.lines().filter_map(parse).filter(|c| c.role=="Button" && c.label==label).count()==1
    }

    pub(super) fn at_target(&self) -> bool { self.phase == Phase::Count(self.target) }

    pub(super) fn proof(&self, limits: &ClickLimits, ui: &str) -> bool {
        let (n, end) = match self.phase {
            Phase::First => return false,
            Phase::Count(n) => (n, None),
            Phase::FinalRead => (self.target, self.finish.as_ref().map(|v| v.1.as_str())),
        };
        if limits.exact_status(ui) != Some(n) { return false; }
        let Some(verb) = self.expected.strip_prefix('已') else { return false };
        let pending = format!("未{verb}");
        let mut found = false;
        for row in ui.lines() {
            let Some(c) = parse(row) else { return false };
            if c.role != "StaticText" { continue; }
            if c.label.contains(&pending) || c.label.chars().count() >= 48 { return false; }
            if !c.label.contains(&self.expected) { continue; }
            let mut parts = c.label.split(['·','|','｜']).map(str::trim);
            if found || parts.next() != Some(&self.expected)
                || parts.next().and_then(|v| v.strip_prefix('第')).and_then(|v| v.strip_suffix('项'))
                    .and_then(|v| v.trim().parse::<u32>().ok()) != Some(n)
                || parts.next() != end || parts.next().is_some() { return false; }
            found = true;
        }
        found
    }

    pub(super) fn summary(&self) -> String {
        format!("核对状态为「{}」，已逐项前进到第 {} 项，最终状态为「{}」。", self.expected, self.target,
            self.finish.as_ref().map_or("", |v| v.1.as_str()))
    }
}

fn button_at<'a>(summary:&'a str, action:&StreamAction) -> Option<&'a str> {
    let StreamAction::Click{x,y,..} = action else { return None };
    let mut hits = summary.lines().filter_map(parse).filter(|c|
        matches!(c.role,"Button"|"MenuButton"|"Link"|"Hyperlink") &&
        (c.x-x).abs() <= 28. && (c.y-y).abs() <= 28.);
    let hit = hits.next()?;
    hits.next().is_none().then_some(hit.label)
}

fn once(goal:&str,label:&str) -> bool {
    if label.is_empty() { return false; }
    let mut previous = "";
    for part in goal.split(['，',',','。','；',';','\n']) {
        let named = part.contains(label) || (previous.contains(label) &&
            ["只点它一次","只点击它一次","只点一次","只点击一次"].contains(&part.trim()));
        if named && (part.contains("点一次") || part.contains("点击一次")
            || (part.contains("只点") && part.contains("一次"))
            || part.to_ascii_lowercase().split_whitespace().any(|word|word=="once")) { return true; }
        previous = part;
    }
    false
}

impl ClickLimits {
    pub(super) fn observe(&mut self, goal:&str, summary:&str) {
        if self.counter.is_some() { return; }
        for clause in goal.split(['，',',','。','；',';','\n']) {
            let clause = clause.trim();
            let clause = clause.strip_prefix("再").or_else(||clause.strip_prefix("然后")).unwrap_or(clause);
            let clause = clause.strip_prefix("请").unwrap_or(clause).trim();
            let Some((name,tail)) = clause.strip_prefix("点击").or_else(||clause.strip_prefix("点"))
                .and_then(|s|s.split_once("直到第")) else {continue};
            if !matches!(name,"下一项"|"下一页"|"下一个") {continue;}
            let Some(num) = tail.strip_suffix(if name=="下一页" {"页"} else {"项"}) else {continue};
            if let Ok(n @ 1..=100) = num.trim().parse::<u32>() {
                if summary.lines().filter_map(parse).any(|c| c.role=="Button" && c.label==name) {
                    self.counter = Some((name.to_owned(),n));
                    return;
                }
            }
        }
    }

    fn count(&self,summary:&str) -> Option<u32> {
        let unit = if self.counter.as_ref()?.0 == "下一页" { '页' } else { '项' };
        let mut counts = summary.lines().filter_map(parse).filter(|c| c.role=="StaticText")
            .flat_map(|c| c.label.split('第').skip(1))
            .filter_map(|s|s.split_once(unit)?.0.trim().parse::<u32>().ok());
        let current = counts.next()?;
        counts.next().is_none().then_some(current)
    }

    fn exact_status(&self,ui:&str) -> Option<u32> {
        let unit = if self.counter.as_ref()?.0 == "下一页" { '页' } else { '项' };
        let current = self.count(ui)?;
        ui.lines().filter_map(parse).filter(|c|c.role=="StaticText")
            .flat_map(|c|c.label.split(['·','|','｜']))
            .any(|part|part.trim().strip_prefix('第').and_then(|s|s.strip_suffix(unit))
                .and_then(|s|s.trim().parse::<u32>().ok()) == Some(current))
            .then_some(current)
    }

    // Only the entire literal navigation instruction can initiate a local run.
    // A later clause, condition or quoted example still requires a planner.
    pub(super) fn literal_target(&self, goal:&str, g:&super::FrameGeometry) -> Option<u32> {
        let (name,target) = self.counter.as_ref()?;
        let mut body = goal.trim().trim_end_matches('。');
        if let Some((prefix,rest)) = body.split_once(['，',',']) {
            let app = prefix.strip_prefix('在')?.trim();
            if !(app.eq_ignore_ascii_case(&g.app) ||
                (app.eq_ignore_ascii_case("chrome") && g.app.eq_ignore_ascii_case("google chrome"))) {
                return None;
            }
            body = rest.trim();
        }
        let body = body.strip_prefix("请").unwrap_or(body).trim();
        let tail = body.strip_prefix("点击").or_else(||body.strip_prefix("点"))?
            .strip_prefix(name)?.strip_prefix("直到第")?;
        let unit = if name=="下一页" {'页'} else {'项'};
        if tail.strip_suffix(unit)?.trim().parse::<u32>().ok()? != *target
            || !g.frontmost || g.pid?<=0 || g.window?<=0 || g.revision.is_none()
            || g.logical_w<=0. || g.logical_h<=0. {return None;}
        Some(*target)
    }

    pub(super) fn literal_start(&self, goal:&str, g:&super::FrameGeometry, ui:&str, rounds:u32)
        -> Option<(String,StreamAction)> {
        let target = self.literal_target(goal,g)?;
        let remaining = match self.exact_status(ui) {
            Some(current) => target.checked_sub(current)?,
            None if self.can_reveal_counter(ui) => target,
            None => return None,
        };
        if remaining==0 || remaining>=rounds {return None;}
        self.navigation_button(ui)
    }

    // Some lists display the item ordinal only after the first explicit Next.
    // Reject numeric, conflicting or truncated evidence instead of inferring 0.
    pub(super) fn can_reveal_counter(&self,ui:&str) -> bool {
        if !matches!(self.counter.as_ref(),Some((name,_)) if name=="下一项" || name=="下一个") {
            return false;
        }
        let mut seen_text = false;
        for row in ui.lines() {
            let Some(c) = parse(row) else { return false; };
            if c.role != "StaticText" { continue; }
            seen_text = true;
            let label = c.label;
            if label.contains('第') || label.chars().count() >= 48 ||
                (label.chars().any(char::is_numeric) && (label.contains(['/','／','项','页','共','%','％']) ||
                    label.split_whitespace().any(|word| word.chars().all(char::is_numeric)))) {
                return false;
            }
        }
        seen_text
    }

    // Recognize the obligation before accepting any model action. A failed
    // transition must not fall back to unrestricted planning.
    pub(super) fn prepare_handoff(&self, goal: &str, g: &super::FrameGeometry, ui: &str) -> Option<Handoff> {
        if !self.can_reveal_counter(ui) || g.window_title.is_empty() { return None; }
        let mut clauses = goal.trim().trim_end_matches('。').split(['，', ',']);
        let (scope, first) = clauses.next()?.split_once("先")?;
        let mut page_bound = false;
        if !scope.is_empty() {
            let scope = scope.strip_prefix('在')?.trim();
            let (app, title) = scope.split_once('的').map_or((scope, None), |(a,t)| (a,Some(t.trim())));
            let app = app.trim();
            if !(app.eq_ignore_ascii_case(&g.app) ||
                (app.eq_ignore_ascii_case("chrome") && g.app.eq_ignore_ascii_case("google chrome"))) {
                return None;
            }
            if let Some(title) = title {
                let title = title.strip_suffix('页').unwrap_or(title).trim();
                let page = g.window_title.strip_suffix(&format!(" - {}", g.app)).unwrap_or(&g.window_title);
                if title.is_empty() || page != title { return None; }
                page_bound = true;
            }
        }
        let label = first.strip_prefix("点一次").or_else(|| first.strip_prefix("点击一次"))?;
        if label.is_empty() || sensitive(label) || ui.lines().filter_map(parse)
            .filter(|c| c.role == "Button" && c.label == label).count() != 1 { return None; }
        let continuation = clauses.next()?.trim();
        let step = continuation.strip_prefix("再").or_else(|| continuation.strip_prefix("然后"))?;
        let target = self.literal_target(step, g)?;
        let mut finish = None;
        // Do not discard a later qualification of the navigation (e.g. stop
        // early on a warning). Only a separate check or a named post-count
        // action and its check may follow. Neither is executed by this path.
        if let Some(tail) = clauses.next() {
            let tail = tail.trim();
            let check = if let Some(action) = tail.strip_prefix("核对计数后") {
                let name = action.strip_prefix("点一次").or_else(|| action.strip_prefix("点击一次"))?;
                if name.is_empty() || sensitive(name) || ui.lines().filter_map(parse)
                    .filter(|c| c.role == "Button" && c.label == name).count() != 1 { return None; }
                finish = Some((name.to_owned(), String::new()));
                clauses.next()?.trim()
            } else { tail };
            let result = check.strip_prefix("检查").or_else(|| check.strip_prefix("核实"))?;
            if let Some((name, status)) = &mut finish {
                let verb = result.strip_prefix('已')?;
                if verb.chars().count() < 2 || !name.starts_with(verb) || ui.contains(result) { return None; }
                *status = result.to_owned();
            }
            if clauses.next().is_some() || !(2..=12).contains(&result.chars().count())
                || !result.chars().all(char::is_alphanumeric)
                || ["不", "别", "仅", "禁", "停", "若", "如", "除非"].iter().any(|s| result.contains(s)) {
                return None;
            }
        }
        self.navigation_button(ui)?;
        let mut pending = ui.lines().filter_map(parse).filter(|c| c.role == "StaticText")
            .filter_map(|c| c.label.strip_prefix("尚未").or_else(|| c.label.strip_prefix('未')))
            .filter(|verb| verb.chars().count() >= 2 && label.starts_with(verb));
        let verb = pending.next()?;
        let expected = format!("已{verb}");
        if pending.next().is_some() || ui.contains(&expected) { return None; }
        let local_review = page_bound && Handoff::read_only_review(label, verb, finish.as_ref());
        Some(Handoff { anchor:g.clone(), local_review, first:label.to_owned(), expected, finish, target, phase:Phase::First })
    }

    pub(super) fn handoff_step(&self, h:&Handoff, g:&super::FrameGeometry, ui:&str, remaining:u32)
        -> Option<(String, StreamAction)> {
        let Phase::Count(n) = h.phase else { return None };
        let reserve = u32::from(h.finish.is_some());
        if n >= h.target || h.target - n + reserve > remaining || !h.permits_window(g)
            || !h.proof(self,ui) { return None; }
        self.navigation_button(ui)
    }

    pub(super) fn expect_first(&mut self, g:&super::FrameGeometry) {
        self.step = Some((g.clone(),1));
    }

    pub(super) fn local_position(&self,ui:&str) -> Option<bool> {
        Some(self.exact_status(ui)? == self.counter.as_ref()?.1)
    }

    pub(super) fn waiting_for_increment(&self,g:&super::FrameGeometry,ui:&str) -> bool {
        self.step.as_ref().is_some_and(|(anchor,n)| !anchor.same_window(g)
            || g.window_title!=anchor.window_title || self.count(ui)!=Some(*n))
    }

    // Only intermediate count reads can skip the extra image. Keep full
    // perception at the transition back to planning and on every retry.
    pub(super) fn intermediate_step(&self) -> bool {
        matches!((&self.step,&self.counter), (Some((_,n)),Some((_,limit)))
            if n < limit)
    }

    pub(super) fn has_counter(&self) -> bool { self.counter.is_some() }

    // Resume only an explicitly bounded forward navigation. Every iteration consumes a new frame and a +1 counter proof.
    pub(super) fn advance(&mut self,g:&super::FrameGeometry,ui:&str)->Option<(String,StreamAction)> {
        let (anchor,expected) = self.step.take()?;
        let (name,target) = self.counter.as_ref()?;
        let current = self.count(ui)?;
        if !matches!(name.as_str(),"下一项"|"下一页"|"下一个") || !anchor.same_window(g)
            || g.window_title!=anchor.window_title || g.pid?<=0 || g.window?<=0 || g.revision.is_none()
            || current!=expected || current>=*target {return None;}
        self.navigation_button(ui)
    }

    fn navigation_button(&self,ui:&str) -> Option<(String,StreamAction)> {
        let (name,_) = self.counter.as_ref()?;
        // Ignore a same-name StaticText child, but never choose among two buttons.
        let mut buttons = ui.lines().filter_map(parse).filter(|c| c.role=="Button" && c.label==name);
        let button = buttons.next()?;
        if buttons.next().is_some() { return None; }
        let Gate::Allow(action) = resolve(StreamAction::Click {
            x:button.x, y:button.y, kind:"click_at"
        },ui) else {return None};
        (button_at(ui,&action)==Some(name.as_str())).then(||(name.clone(),action))
    }

    pub(super) fn pending_count(&self, summary:&str) -> Option<String> {
        let (name,target) = self.counter.as_ref()?;
        let Some(current) = self.count(summary) else {
            return Some("Counter unavailable or ambiguous. Inspect the screen. Do not assume success.".into());
        };
        if current == *target { return None; }
        if current > *target {
            return Some(format!("Observed {current}, beyond target {target}. Stop advancing. Ask the user."));
        }
        if self.exact_status(summary) == Some(current) && self.navigation_button(summary).is_some()
            && matches!(resolve(StreamAction::ClickLabel(name.clone()),summary), Gate::Allow(_)) {
            return Some(format!("Observed {current}/{target}. If all prior steps are verified and navigation is next, issue CLICK_LABEL {name} once now. The runtime checks each increment. Do not replay earlier clicks or wait for the counter to move by itself."));
        }
        Some(format!("Observed item {current}, target {target}. Verify the counter after each {name} click. Do not restart or finish early."))
    }

    pub(super) fn blocked(&self, goal:&str, g:&super::FrameGeometry, ui:&str, act:&StreamAction, frame_changed: bool) -> bool {
        if self.step.is_some() && !matches!(act,StreamAction::Wait(_) | StreamAction::WaitFor(_)) {
            return true;
        }
        let StreamAction::Click{x, y, kind} = act else {return false};
        let label = button_at(ui,act);
        if let Some((name,target)) = &self.counter {
            if label==Some(name.as_str()) {
                return *kind=="doubleclick" || self.count(ui).is_some_and(|v| v>=*target);
            }
        }
        if *kind=="doubleclick" && label.is_some_and(|s| once(goal,s)) {return true;}
        if self.spent.iter().any(|(pid,win,name,prior)| {
            *pid == g.pid && *win == g.window && (label==Some(name.as_str()) ||
                (label.is_none() && prior.same_or_near(act)))
        }) {
            return true;
        }
        // Prevent double-clicking the exact same spot (labeled or unlabeled) on the same
        // (pid, window, window_title) when the screen actually reacted (async downloads,
        // mute/play icon toggles, etc.) unless the user explicitly asked to repeat it.
        // When `frame_changed == false`, let the existing stalled-click / review gate handle it.
        if frame_changed && *kind != "rightclick" && !goal_requests_repeat(goal) {
            if self.recent_clicks.iter().any(|(pid, win, title, px, py)| {
                *pid == g.pid
                    && *win == g.window
                    && *title == g.window_title
                    && (x - px).abs() <= CLICK_COOLDOWN_RADIUS
                    && (y - py).abs() <= CLICK_COOLDOWN_RADIUS
            }) {
                return true;
            }
        }
        false
    }

    pub(super) fn ack(&mut self, goal:&str,g:&super::FrameGeometry,ui:&str,act:&StreamAction) {
        if matches!(act,StreamAction::Wait(_)|StreamAction::WaitFor(_)) {return;}
        self.step = self.counter.as_ref().and_then(|(name,_)| {
            if button_at(ui,act)? != name {return None;}
            Some((g.clone(),self.count(ui)?.checked_add(1)?))
        });
        if let StreamAction::Click { x, y, kind } = act {
            if *kind != "rightclick" {
                self.recent_clicks.retain(|(pid, win, title, _, _)| {
                    *pid == g.pid && *win == g.window && *title == g.window_title
                });
                self.recent_clicks.push((g.pid, g.window, g.window_title.clone(), *x, *y));
                if self.recent_clicks.len() > 16 {
                    self.recent_clicks.remove(0);
                }
            }
        }
        if let Some(label) = button_at(ui,act) {
            let protect_once = once(goal, label)
                || (!goal_requests_repeat(goal)
                    && (is_one_shot_side_effect_label(label) || is_toggle_label(label)));
            if protect_once {
                self.spent.push((g.pid,g.window,label.to_owned(),act.clone()));
            }
        }
    }

    pub(super) fn guidance(&self, g:&super::FrameGeometry) -> String {
        let mut out = String::new();
        let names: Vec<_> = self.spent.iter().filter(|(p,w,_,_)| *p==g.pid && *w==g.window)
            .map(|(_,_,n,_)|n.as_str()).collect();
        if !names.is_empty() {
            out.push_str(&format!("\nAlready dispatched once (never repeat, including via coordinates or keys): {}. Inspect the resulting state and continue ONLY unfinished steps.", names.join(", ")));
        }
        let coords: Vec<String> = self.recent_clicks.iter()
            .filter(|(p, w, title, _, _)| *p == g.pid && *w == g.window && *title == g.window_title)
            .map(|(_, _, _, x, y)| format!("({:.0}, {:.0})", x, y))
            .collect();
        if !coords.is_empty() {
            out.push_str(&format!("\nAlready clicked on this view (do NOT click again unless the page/title changed): {}. Wait for its effect or move to the next control.", coords.join(", ")));
        }
        out
    }
}
