use mens0_contract::CoverageRef;

/// 活动 coverage 与 episode coverage 的重叠得分 [0,1]。
pub fn coverage_overlap_score(active: &[CoverageRef], episode: &[CoverageRef]) -> f32 {
    if active.is_empty() || episode.is_empty() {
        return 0.0;
    }
    let hits = active.iter().filter(|a| {
        episode.iter().any(|e| {
            a.path == e.path && a.start_line.max(e.start_line) <= a.end_line.min(e.end_line)
        })
    }).count();
    hits as f32 / active.len() as f32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlap_when_same_file_and_lines() {
        let active = vec![CoverageRef {
            path: "src/a.rs".into(),
            start_line: 10,
            end_line: 20,
        }];
        let ep = vec![CoverageRef {
            path: "src/a.rs".into(),
            start_line: 15,
            end_line: 25,
        }];
        assert!(coverage_overlap_score(&active, &ep) > 0.0);
    }
}
