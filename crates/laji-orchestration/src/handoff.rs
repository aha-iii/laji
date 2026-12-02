//! HandoffPack JSON 辅助。

use laji_core::{AgentError, AgentResult, HandoffPack};

pub fn serialize_handoff(pack: &HandoffPack) -> AgentResult<String> {
    serde_json::to_string_pretty(pack).map_err(|e| AgentError::Other(format!("handoff json: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use laji_core::HandoffFact;

    #[test]
    fn roundtrip_handoff() {
        let pack = HandoffPack {
            goal: "audit todos".into(),
            facts: vec![HandoffFact {
                key: "scope".into(),
                value: "lib/".into(),
            }],
            constraints: vec!["read-only".into()],
            output_schema_hint: None,
        };
        let s = serialize_handoff(&pack).unwrap();
        assert!(s.contains("audit todos"));
    }
}
