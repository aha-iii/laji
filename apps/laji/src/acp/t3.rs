//! Unwrap T3 Code's ACP text envelope before it becomes a Laji user message.

const RUNTIME_PREFIX: &str =
    "\n<runtime_info>In case you're asked: you are running in T3 Code";

pub(super) fn normalize(prompt: &str) -> (&str, Option<bool>) {
    let mut text = strip_runtime_suffix(prompt);
    let mut read_only = None;
    // T3 can layer its interaction mode and orchestration instructions.
    while let Some((instructions, user_request, mode)) = unwrap_instructions(text) {
        if mode {
            read_only = match instructions.lines().next() {
                Some("## T3 Code interaction mode: Plan") => Some(true),
                Some("## T3 Code interaction mode: Default") => Some(false),
                _ => read_only,
            };
        }
        text = user_request;
    }
    (retry_message(text).unwrap_or(text), read_only)
}

fn strip_runtime_suffix(prompt: &str) -> &str {
    let Some(offset) = prompt.rfind(RUNTIME_PREFIX) else {
        return prompt;
    };
    let mut suffix = &prompt[offset..];
    for (open, close) in [
        ("<runtime_info>", "</runtime_info>"),
        ("<pull_request_linking>", "</pull_request_linking>"),
        ("<workspace_folders>", "</workspace_folders>"),
    ] {
        if let Some(rest) = suffix.trim_start().strip_prefix(open) {
            let Some((_, remaining)) = rest.split_once(close) else {
                return prompt;
            };
            suffix = remaining;
        }
    }
    if suffix.trim().is_empty() {
        prompt[..offset].trim_end()
    } else {
        prompt
    }
}

fn unwrap_instructions(text: &str) -> Option<(&str, &str, bool)> {
    let text = text.trim();
    for (open, close, mode) in [
        ("<t3_code_instructions>", "</t3_code_instructions>", true),
        (
            "<t3_code_orchestration_instructions>",
            "</t3_code_orchestration_instructions>",
            false,
        ),
    ] {
        let Some(rest) = text.strip_prefix(open) else {
            continue;
        };
        let (instructions, rest) = rest.split_once(close)?;
        let user_request = rest
            .trim()
            .strip_prefix("<user_request>")?
            .strip_suffix("</user_request>")?;
        return Some((instructions.trim(), user_request.trim(), mode));
    }
    None
}

// T3 replays the prior request after a provider fails to open. Drop this replay
// only when it contains nothing beyond the repeated user text and startup status.
fn retry_message(text: &str) -> Option<&str> {
    let (history, request) = text.rsplit_once("\n\nUser message:\n")?;
    if !history.starts_with("Context handoff (delta_since_target_last_seen):\nProvider context handoff.") {
        return None;
    }
    let mut records = history.split("\n\n[Historical ");
    records.next()?;
    let mut repeated_request = false;
    let mut startup_failure = false;
    for record in records {
        let (header, body) = record.split_once("]\n")?;
        let kind = header.split(';').next()?;
        match kind {
            "user" if same_question(body, request) => repeated_request = true,
            "assistant"
                if header.starts_with("assistant; command_execution;")
                    && body.trim() == "Command: Preparing workspace\nExit code: 0\nWorkspace preparation completed." => {}
            "assistant"
                if header.starts_with("assistant; error;")
                    && header.contains("signal:provider-session-open-failure")
                    && body.starts_with("Failed to open ")
                    && body.trim().lines().count() == 1 =>
            {
                startup_failure = true;
            }
            _ => return None,
        }
    }
    (repeated_request && startup_failure).then_some(request)
}

fn same_question(previous: &str, current: &str) -> bool {
    previous.trim().trim_end_matches(['?', '？']) == current.trim().trim_end_matches(['?', '？'])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_t3_instructions_and_runtime_suffix() {
        let prompt = "<t3_code_instructions>\n## T3 Code interaction mode: Default\nInstructions\n</t3_code_instructions>\n\n<user_request>\n1=1？\n</user_request>\n<runtime_info>In case you're asked: you are running in T3 Code.</runtime_info>\n\n<pull_request_linking>Instructions</pull_request_linking>\n\n<workspace_folders>Example</workspace_folders>";
        assert_eq!(normalize(prompt), ("1=1？", Some(false)));
    }

    #[test]
    fn collapses_failed_start_retry_but_keeps_substantive_handoffs() {
        let retry = "Context handoff (delta_since_target_last_seen):\nProvider context handoff. Thread: dummy.\n\n[Historical user; user_message; item=first]\n1=1\n\n[Historical assistant; command_execution; item=preparation]\nCommand: Preparing workspace\nExit code: 0\nWorkspace preparation completed.\n\n[Historical assistant; error; item=signal:provider-session-open-failure]\nFailed to open provider session.\n\nUser message:\n1=1？";
        assert_eq!(normalize(retry), ("1=1？", None));

        let handoff = retry.replace("Failed to open provider session.", "Investigated the tests.");
        assert_eq!(normalize(&handoff), (handoff.as_str(), None));
        let different_request = retry.replace("1=1？", "Tell me more");
        assert_eq!(normalize(&different_request), (different_request.as_str(), None));
    }

    #[test]
    fn retains_plan_mode_and_preserves_unrecognized_user_markup() {
        let plan = "<t3_code_instructions>\n## T3 Code interaction mode: Plan\n</t3_code_instructions>\n\n<user_request>\nReview the tests\n</user_request>";
        assert_eq!(normalize(plan), ("Review the tests", Some(true)));
        let user_text = "Explain <runtime_info>this tag</runtime_info>";
        assert_eq!(normalize(user_text), (user_text, None));
    }
}
