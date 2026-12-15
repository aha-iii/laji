//! Optional, process-local prompt cache diagnostics. No prompt content is logged.

use std::collections::VecDeque;
use std::hash::{BuildHasher, RandomState};
use std::sync::{Mutex, OnceLock};

use laji_core::{current_model_log_context, ModelConfig, ModelLogContext, TokenUsage};
use serde_json::Value;

const MAX_SESSIONS: usize = 128;

struct Fingerprints {
    route: u64,
    tools: u64,
    tool_choice: u64,
    system: u64,
    messages: Vec<u64>,
}

pub(crate) struct CachePrefixTrace {
    context: Option<ModelLogContext>,
    call_kind: &'static str,
    model: String,
    request: Fingerprints,
}

fn hasher() -> &'static RandomState {
    static HASHER: OnceLock<RandomState> = OnceLock::new();
    HASHER.get_or_init(RandomState::new)
}

fn wire_fingerprint(value: &Value) -> u64 {
    // Cache-control metadata can move between otherwise identical wire blocks.
    let has_markers = value
        .as_array()
        .or_else(|| value.get("content").and_then(Value::as_array))
        .is_some_and(|blocks| blocks.iter().any(|block| block.get("cache_control").is_some()));
    if !has_markers {
        return hasher().hash_one(value);
    }
    let mut value = value.clone();
    let remove_marker = |block: &mut Value| {
        if let Some(fields) = block.as_object_mut() {
            fields.remove("cache_control");
        }
    };
    if let Some(items) = value.as_array_mut() {
        items.iter_mut().for_each(remove_marker);
    } else if let Some(blocks) = value.get_mut("content").and_then(Value::as_array_mut) {
        blocks.iter_mut().for_each(remove_marker);
    }
    hasher().hash_one(&value)
}

impl Fingerprints {
    fn for_request(body: &Value, model: &ModelConfig) -> Self {
        Self {
            route: hasher().hash_one((
                &model.provider,
                &model.profile,
                &model.base_url,
                &model.model_id,
                &body["thinking"],
                &body["reasoning_effort"],
                &body["prompt_cache_key"],
            )),
            tools: wire_fingerprint(&body["tools"]),
            tool_choice: wire_fingerprint(&body["tool_choice"]),
            system: wire_fingerprint(&body["system"]),
            messages: body["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .map(wire_fingerprint)
                .collect(),
        }
    }

    fn compare_with(&self, previous: &Self) -> (&'static str, usize) {
        if self.route != previous.route {
            return ("route_or_model_settings", 0);
        }
        if self.tools != previous.tools {
            return ("tools", 0);
        }
        if self.system != previous.system {
            return ("system", 0);
        }
        if self.tool_choice != previous.tool_choice {
            return ("tool_choice", 0);
        }
        let common = self
            .messages
            .iter()
            .zip(&previous.messages)
            .take_while(|(current, previous)| current == previous)
            .count();
        let change = if common < previous.messages.len() {
            "history"
        } else if common < self.messages.len() {
            "append"
        } else {
            "identical"
        };
        (change, common)
    }
}

impl CachePrefixTrace {
    pub(crate) fn configured(body: &Value, model: &ModelConfig) -> Option<Self> {
        static ENABLED: OnceLock<bool> = OnceLock::new();
        ENABLED
            .get_or_init(|| std::env::var("LAJI_PROMPT_CACHE_TRACE").as_deref() == Ok("1"))
            .then(|| Self {
                context: current_model_log_context(),
                call_kind: laji_core::ports::model_log::MODEL_CALL_KIND
                    .try_with(|kind| *kind)
                    .unwrap_or("agent"),
                model: model.model_id.clone(),
                request: Fingerprints::for_request(body, model),
            })
    }

    pub(crate) fn log(self, usage: &TokenUsage) {
        struct PreviousRequest {
            session_root: String,
            call_kind: &'static str,
            run_id: String,
            request: Fingerprints,
        }
        static RECENT: Mutex<VecDeque<PreviousRequest>> = Mutex::new(VecDeque::new());

        let (change, common_messages, previous_run) = if let Some(context) = &self.context {
            let mut recent = RECENT.lock().unwrap_or_else(|error| error.into_inner());
            let same_run = recent.iter().position(|entry| {
                entry.run_id == context.run_id && entry.call_kind == self.call_kind
            });
            let previous = same_run.and_then(|index| recent.remove(index));
            let previous = previous.as_ref().or_else(|| {
                recent.iter().rev().find(|entry| {
                    entry.session_root == context.session_root && entry.call_kind == self.call_kind
                })
            });
            let comparison = previous
                .map(|entry| {
                    let (change, common) = self.request.compare_with(&entry.request);
                    (change, common, entry.run_id.clone())
                })
                .unwrap_or(("first_request", 0, String::new()));
            recent.push_back(PreviousRequest {
                session_root: context.session_root.clone(),
                call_kind: self.call_kind,
                run_id: context.run_id.clone(),
                request: self.request,
            });
            if recent.len() > MAX_SESSIONS {
                recent.pop_front();
            }
            comparison
        } else {
            ("unscoped_request", 0, String::new())
        };

        tracing::info!(
            target: "laji_model::prompt_cache",
            run_id = self.context.as_ref().map(|context| context.run_id.as_str()).unwrap_or(""),
            session_root = self.context.as_ref().map(|context| context.session_root.as_str()).unwrap_or(""),
            model = %self.model,
            call_kind = self.call_kind,
            previous_run = %previous_run,
            change,
            common_messages,
            input_tokens = usage.input_tokens,
            input_estimated = usage.estimated,
            cache_read_tokens = ?usage.cache_read_reported.then_some(usage.cache_read_tokens),
            "prompt cache trace",
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn detects_tool_and_history_changes_but_ignores_moving_markers() {
        let model = ModelConfig::direct("anthropic", "test", "");
        let body = json!({
            "system": [{"type":"text","text":"system"}],
            "messages": [{"role":"user","content":[{"type":"text","text":"task","cache_control":{"type":"ephemeral"}}]}],
            "tools": [{"name":"read"}],
        });
        let first = Fingerprints::for_request(&body, &model);
        let mut next = body.clone();
        next["messages"][0]["content"][0].as_object_mut().unwrap().remove("cache_control");
        next["messages"].as_array_mut().unwrap().push(json!({"role":"assistant","content":"result"}));
        assert_eq!(Fingerprints::for_request(&next, &model).compare_with(&first), ("append", 1));

        next["messages"][0]["content"][0]["text"] = json!("changed task");
        assert_eq!(Fingerprints::for_request(&next, &model).compare_with(&first), ("history", 0));
        next["tools"][0]["name"] = json!("search");
        assert_eq!(Fingerprints::for_request(&next, &model).compare_with(&first), ("tools", 0));
    }
}
