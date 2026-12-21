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
}

pub(super) fn has_unique(frame:&serde_json::Value, name:&str) -> bool {
    frame["ui_summary"].as_str().unwrap_or_default().lines()
        .filter_map(parse).filter(|item|item.label==name).take(2).count()==1
}

// Accept only a complete literal instruction. No fuzzy matches, replacement or
// implicit submit. The native driver must still verify emptiness and read back.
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
