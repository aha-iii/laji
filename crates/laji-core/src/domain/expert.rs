//! Per-run expert persona selection (CreateRun / spawn_subagent `agent`).

/// How a Run resolves which expert persona to inject.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum ExpertSelection {
    /// Empty CreateRun field — inject enabled-expert catalog from `experts-registry.json`.
    #[default]
    Registry,
    /// Explicitly disable persona for this Run (`expert = "none"`).
    Disabled,
    /// Use installed expert by id.
    Id(String),
    /// Multiple installed experts by id (`expert = "a,b"`): inject a delegation
    /// catalog containing exactly these experts (desktop per-session picks).
    Ids(Vec<String>),
}

impl ExpertSelection {
    pub fn from_field(raw: &str) -> Self {
        let t = raw.trim();
        if t.is_empty() {
            Self::Registry
        } else if t.eq_ignore_ascii_case("none") {
            Self::Disabled
        } else if t.contains(',') {
            let mut ids: Vec<String> = Vec::new();
            for part in t.split(',') {
                let id = part.trim();
                if !id.is_empty() && !ids.iter().any(|x| x == id) {
                    ids.push(id.to_string());
                }
            }
            if ids.is_empty() {
                Self::Registry
            } else if ids.len() == 1 {
                Self::Id(ids.remove(0))
            } else {
                Self::Ids(ids)
            }
        } else {
            Self::Id(t.to_string())
        }
    }

    pub fn as_stored(&self) -> String {
        match self {
            Self::Registry => String::new(),
            Self::Disabled => "none".to_string(),
            Self::Id(id) => id.clone(),
            Self::Ids(ids) => ids.join(","),
        }
    }

    pub fn from_stored(raw: &str) -> Self {
        Self::from_field(raw)
    }

    pub fn explicit_id(&self) -> Option<&str> {
        match self {
            Self::Id(id) => Some(id.as_str()),
            _ => None,
        }
    }

    /// Expert ids listed by this selection (single or multi); empty for registry/disabled.
    pub fn listed_ids(&self) -> Vec<String> {
        match self {
            Self::Id(id) => vec![id.clone()],
            Self::Ids(ids) => ids.clone(),
            _ => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_selection() {
        assert_eq!(ExpertSelection::from_field(""), ExpertSelection::Registry);
        assert_eq!(
            ExpertSelection::from_field("none"),
            ExpertSelection::Disabled
        );
        assert_eq!(
            ExpertSelection::from_field("coach"),
            ExpertSelection::Id("coach".into())
        );
        assert_eq!(ExpertSelection::Disabled.as_stored(), "none");
        assert_eq!(ExpertSelection::Id("x".into()).as_stored(), "x");
    }

    #[test]
    fn multi_id_selection() {
        assert_eq!(
            ExpertSelection::from_field("coach, reviewer"),
            ExpertSelection::Ids(vec!["coach".into(), "reviewer".into()])
        );
        assert_eq!(
            ExpertSelection::Ids(vec!["coach".into(), "reviewer".into()]).as_stored(),
            "coach,reviewer"
        );
        // Duplicates / empties collapse; a single id degrades to Id.
        assert_eq!(
            ExpertSelection::from_field("coach,,coach"),
            ExpertSelection::Id("coach".into())
        );
        assert_eq!(ExpertSelection::from_field(",,"), ExpertSelection::Registry);
        assert_eq!(
            ExpertSelection::from_field("coach,reviewer").listed_ids(),
            vec!["coach".to_string(), "reviewer".to_string()]
        );
    }
}
