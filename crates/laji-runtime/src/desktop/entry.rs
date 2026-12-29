//! Limit only calls proposed by the outer chat model. The desktop observer
//! keeps its private raw sink; it must not recursively dispatch another run.
use laji_core::ToolDefinition;
use serde_json::{json, Value};

pub(crate) const TOOL: &str = "builtin:computer_use";

pub(crate) fn describe(def: &mut ToolDefinition) {
    if def.name != TOOL {
        return;
    }
    let schema = &mut def.parameters_schema;
    def.description = "Delegate a self-contained desktop objective to the visual executor. Use its result to decide the next step, including other tools or another distinct desktop objective. Never send individual actions.".into();
    let intent = schema["properties"]["intent"].clone();
    *schema = json!({
        "type":"object", "additionalProperties":false,
        "properties":{
            "intent":intent,
            "goal":{"type":"string","minLength":1,"description":"Self-contained remaining task, target, exact data, constraints and stop condition. Include confirmed progress, verify current state first and do not replay completed work."},
            "app":{"type":"string","description":"Optional starting app or PID, only when known."},
            "resume_session":{"type":"boolean","description":"Set true only to continue on the last verified desktop target after another tool or turn. Omit app and existing_tab. The engine rechecks the live target before using prior progress. For a new target omit this flag."},
            "op":{"type":"string","enum":["run"]}
        },
        "required":["goal","intent"]
    });
    schema["properties"]["existing_tab"] = json!({
        "type":"string","minLength":1,"maxLength":512,
        "description":"For continuing an existing Chrome or Edge page, pass its known exact tab title without browser suffix and specify app. Searches all windows without opening a new page. Never invent a title."
    });
}

pub(crate) fn invalid_arguments(raw: &str) -> Option<String> {
    let args = serde_json::from_str::<Value>(raw).unwrap_or(Value::Null);
    let valid = args.as_object().is_some_and(|map| {
        map.keys().all(|key| matches!(key.as_str(), "goal" | "op" | "app" | "intent" | "existing_tab" | "resume_session"))
            && map.get("resume_session").is_none_or(|v| v.is_boolean()
                && (v == false || (args["app"].is_null() && !map.contains_key("existing_tab"))))
            && map.get("existing_tab").is_none_or(|title| title.as_str().is_some_and(|s| !s.trim().is_empty() && s.chars().count() <= 512 && !s.chars().any(char::is_control))
                && args["app"].as_str().is_some_and(|s| !s.trim().is_empty()))
            && map.get("op").is_none_or(|op| op == "run")
            && map.get("app").is_none_or(|app| app.is_string() || app.is_null())
            && args["goal"].as_str().is_some_and(|goal| !goal.trim().is_empty())
    });
    (!valid).then(|| "未执行。请用 op=run 提交完整桌面目标 goal，可选 app。不要传 action、坐标或截图参数。".into())
}

// A blocked objective may need a different desktop operation. Only a real
// interruption or a request for user input suspends further desktop work.
#[derive(Default)]
pub(crate) struct DesktopState {
    pub(crate) suspended: bool,
    blocked: bool,
    placeholders: u8,
}

impl DesktopState {
    pub(crate) fn observe(&mut self, output: &str) {
        use laji_core::ports::checkpoint::DesktopStatus;
        #[derive(serde::Deserialize)]
        struct Receipt {
            desktop_status: DesktopStatus,
        }
        let Ok(receipt) = serde_json::from_str::<Receipt>(output) else { return };
        self.suspended |= matches!(receipt.desktop_status,
            DesktopStatus::Paused | DesktopStatus::Stopped | DesktopStatus::NeedsInput);
        self.blocked = receipt.desktop_status != DesktopStatus::Completed;
        self.placeholders = 0;
    }

    pub(crate) fn stalled(&self) -> bool {
        self.placeholders >= 2
    }

    // Do not confuse a shell acknowledgement with a desktop action. Leave
    // real commands (including pipelines, substitutions and redirects) alone.
    pub(crate) fn check_terminal(&mut self, raw: &str) -> Option<String> {
        if !self.blocked { return None; }
        let args: Value = serde_json::from_str(raw).ok()?;
        let cmd = args["command"].as_str()?.trim();
        let echo = cmd.split_once(char::is_whitespace).is_some_and(|(verb, value)|
            verb.eq_ignore_ascii_case("echo") && !value.contains(['$', '%', '|', ';', '&', '>', '<', '\n', '\r', '(', ')', '\u{60}']));
        let noop = matches!(cmd, "$null = 1" | "$null=1" | "true" | "/usr/bin/true" | ":" | "exit 0");
        if !echo && !noop {
            self.placeholders = 0;
            return None;
        }
        self.placeholders = self.placeholders.saturating_add(1);
        Some(if self.suspended || self.stalled() {
            "终端占位命令不会推进桌面任务。已停止空操作，请说明阻塞原因和需要用户确认的内容。"
        } else {
            "未执行占位命令。终端输出不能切换窗口。computer_use 仍可用，请根据受阻原因提交不同的恢复目标，或询问用户。"
        }.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_atomic_actions_without_consuming_future_goals() {
        for old in [
            json!({"app":"chrome.exe","op":"screenshot"}),
            json!({"action":"click","op":"run","window":723138,"x":570,"y":390}),
            json!({"op":"write","action":"key","key":"Ctrl+End"}),
            json!({"goal":" "}),
            json!({"goal":"continue","resume_session":true,"app":"chrome"}),
            json!({"goal":"continue","resume_session":"yes"}),
            json!({"goal":"inspect","existing_tab":"Draft"}),
            json!({"goal":"inspect","app":"chrome","existing_tab":" "}),
            json!({"op":"run","goal":"修改文档","action":"click"}),
        ] {
            assert!(invalid_arguments(&old.to_string()).is_some());
        }
        assert!(invalid_arguments(r#"{"goal":"continue","resume_session":true}"#).is_none());
        for goal in ["读取标题格式", "写入整理好的草稿"] {
            assert!(invalid_arguments(&json!({"goal":goal}).to_string()).is_none());
        }
    }

    #[test]
    fn blocked_is_recoverable_but_takeover_stays_latched() {
        let mut state = DesktopState::default();
        state.observe(r#"{"desktop_status":"blocked"}"#);
        assert!(!state.suspended);
        assert!(state.check_terminal(r#"{"command":"git log -1"}"#).is_none());
        assert!(state.check_terminal(r#"{"command":"echo $env:PATH"}"#).is_none());
        assert!(state.check_terminal(r#"{"command":"echo noop"}"#).is_some());
        assert!(state.check_terminal(r#"{"command":"true"}"#).is_some());
        assert!(state.check_terminal(r#"{"command":":"}"#).is_some());
        assert!(state.check_terminal(r#"{"command":"$null = 1"}"#).is_some());
        assert!(state.stalled());
        state.observe(r#"{"desktop_status":"completed"}"#);
        assert!(!state.stalled());
        assert!(state.check_terminal(r#"{"command":"echo ok"}"#).is_none());
        for status in ["needs_input","paused","stopped"] {
            let mut state = DesktopState::default();
            state.observe(&json!({"desktop_status":status}).to_string());
            state.observe("invalid arguments");
            assert!(state.suspended);
        }
    }

    #[test]
    fn model_schema_is_task_only() {
        let mut def = ToolDefinition {
            name: TOOL.into(),
            kind: laji_core::ToolKind::Execute,
            description: String::new(),
            parameters_schema: json!({"properties":{"intent":{"type":"string"},"action":{},"x":{}}}),
        };
        describe(&mut def);
        let schema = def.parameters_schema;
        assert_eq!(schema["properties"]["op"]["enum"], json!(["run"]));
        assert_eq!(schema["required"], json!(["goal", "intent"]));
        assert_eq!(schema["properties"].as_object().unwrap().len(), 6);
        assert_eq!(schema["additionalProperties"], false);
    }
}
