//! 结果聚合与输出：`Report`（JSON）、Markdown、终端表格，以及与 baseline 的回归比较。

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{EvalError, EvalResult};
use crate::runner::RunResult;
use crate::task::Category;

/// token 中位数上涨超过该百分比视为回归（`--token-regression-percent` 的默认值）。
pub const DEFAULT_TOKEN_REGRESSION_PERCENT: f64 = 10.0;
/// `report.json` 的格式版本；字段增删时递增，`diff` 拒绝不同版本。
pub const REPORT_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct CategoryStat {
    pub total: u32,
    pub passed: u32,
}

/// 最近邻秩百分位（nearest-rank）；空集为 0。
pub fn percentile(sorted: &[u64], pct: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let rank = ((pct / 100.0) * sorted.len() as f64).ceil() as usize;
    sorted[rank.clamp(1, sorted.len()) - 1]
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct Distribution {
    pub p50: u64,
    pub p95: u64,
    pub total: u64,
}

impl Distribution {
    pub fn of(values: impl Iterator<Item = u64>) -> Self {
        let mut v: Vec<u64> = values.collect();
        v.sort_unstable();
        Self {
            p50: percentile(&v, 50.0),
            p95: percentile(&v, 95.0),
            total: v.iter().sum(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Failure {
    pub task_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Report {
    pub version: u32,
    /// Unix 毫秒。
    pub generated_at_ms: i64,
    pub model_source: String,
    pub model_id: String,
    pub fixtures_dir: String,
    pub total: u32,
    pub passed: u32,
    /// `passed / total`，0–1；`total = 0` 时为 0。
    pub pass_rate: f64,
    pub by_category: BTreeMap<Category, CategoryStat>,
    pub tokens_in: Distribution,
    pub tokens_out: Distribution,
    /// 输入 + 输出 token 之和的分布；baseline 比较用它的 p50。
    pub tokens_total: Distribution,
    pub duration_ms: Distribution,
    pub tool_calls_total: u32,
    pub tool_failures_total: u32,
    pub skipped_checks: u32,
    pub failures: Vec<Failure>,
    pub results: Vec<RunResult>,
}

impl Report {
    pub fn build(
        results: Vec<RunResult>,
        model_source: &str,
        model_id: &str,
        fixtures_dir: &Path,
    ) -> Self {
        let total = results.len() as u32;
        let passed = results.iter().filter(|r| r.passed).count() as u32;
        let mut by_category: BTreeMap<Category, CategoryStat> = BTreeMap::new();
        for r in &results {
            let s = by_category.entry(r.category).or_default();
            s.total += 1;
            if r.passed {
                s.passed += 1;
            }
        }
        let failures = results
            .iter()
            .filter(|r| !r.passed)
            .map(|r| Failure {
                task_id: r.task_id.clone(),
                reason: failure_reason(r),
            })
            .collect();
        Self {
            version: REPORT_VERSION,
            generated_at_ms: now_ms(),
            model_source: model_source.to_string(),
            model_id: model_id.to_string(),
            fixtures_dir: fixtures_dir.display().to_string(),
            total,
            passed,
            pass_rate: if total == 0 {
                0.0
            } else {
                passed as f64 / total as f64
            },
            by_category,
            tokens_in: Distribution::of(results.iter().map(|r| r.tokens_in)),
            tokens_out: Distribution::of(results.iter().map(|r| r.tokens_out)),
            tokens_total: Distribution::of(results.iter().map(|r| r.tokens_in + r.tokens_out)),
            duration_ms: Distribution::of(results.iter().map(|r| r.duration_ms)),
            tool_calls_total: results.iter().map(|r| r.tool_calls).sum(),
            tool_failures_total: results.iter().map(|r| r.tool_failures).sum(),
            skipped_checks: results
                .iter()
                .flat_map(|r| r.checks.iter())
                .filter(|c| c.skipped)
                .count() as u32,
            failures,
            results,
        }
    }

    pub fn all_passed(&self) -> bool {
        self.total > 0 && self.passed == self.total
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string_pretty(self).unwrap_or_else(|e| format!("{{\"error\":\"{e}\"}}"))
    }

    pub fn load(path: &Path) -> EvalResult<Self> {
        let text = std::fs::read_to_string(path).map_err(|e| EvalError::Io {
            path: path.to_path_buf(),
            source: e,
        })?;
        let r: Self = serde_json::from_str(&text).map_err(|e| EvalError::Report {
            path: path.to_path_buf(),
            reason: e.to_string(),
        })?;
        if r.version != REPORT_VERSION {
            return Err(EvalError::Report {
                path: path.to_path_buf(),
                reason: format!("version {} (expected {REPORT_VERSION})", r.version),
            });
        }
        Ok(r)
    }

    /// Markdown 报告：摘要、按类别、逐任务、失败详情、（可选）baseline 比较。
    pub fn to_markdown(&self, comparison: Option<&Comparison>) -> String {
        let mut md = String::new();
        md.push_str("# Laji eval report\n\n");
        md.push_str(&format!(
            "- model source: `{}` ({})\n- fixtures: `{}`\n- tasks: **{}/{} passed** ({:.1}%)\n- tokens (in+out): p50 {} · p95 {} · total {}\n- duration: p50 {} ms · p95 {} ms · total {} ms\n- tool calls: {} ({} failed) · skipped checks: {}\n\n",
            self.model_source,
            self.model_id,
            self.fixtures_dir,
            self.passed,
            self.total,
            self.pass_rate * 100.0,
            self.tokens_total.p50,
            self.tokens_total.p95,
            self.tokens_total.total,
            self.duration_ms.p50,
            self.duration_ms.p95,
            self.duration_ms.total,
            self.tool_calls_total,
            self.tool_failures_total,
            self.skipped_checks,
        ));

        md.push_str(
            "## By category\n\n| Category | Passed | Total | Rate |\n|---|---:|---:|---:|\n",
        );
        for (c, s) in &self.by_category {
            md.push_str(&format!(
                "| {} | {} | {} | {:.0}% |\n",
                c.as_str(),
                s.passed,
                s.total,
                if s.total == 0 {
                    0.0
                } else {
                    s.passed as f64 * 100.0 / s.total as f64
                }
            ));
        }

        md.push_str("\n## Tasks\n\n| Task | Category | Status | Pass | Tokens in/out | Tools (fail) | Turns | ms |\n|---|---|---|:-:|---:|---:|---:|---:|\n");
        for r in &self.results {
            md.push_str(&format!(
                "| `{}` | {} | {} | {} | {}/{} | {} ({}) | {} | {} |\n",
                r.task_id,
                r.category.as_str(),
                r.status.as_deref().unwrap_or("-"),
                if r.passed { "✅" } else { "❌" },
                r.tokens_in,
                r.tokens_out,
                r.tool_calls,
                r.tool_failures,
                r.turns,
                r.duration_ms
            ));
        }

        if !self.failures.is_empty() {
            md.push_str("\n## Failures\n\n");
            for r in self.results.iter().filter(|r| !r.passed) {
                md.push_str(&format!("### `{}`\n\n", r.task_id));
                if let Some(e) = &r.error {
                    md.push_str(&format!("- error: `{e}`\n"));
                }
                for c in r.checks.iter().filter(|c| !c.passed) {
                    md.push_str(&format!("- ❌ `{}`: {}\n", c.name, c.detail));
                }
                md.push('\n');
            }
        }

        if let Some(cmp) = comparison {
            md.push_str("\n## Baseline comparison\n\n");
            md.push_str(&cmp.to_markdown());
        }
        md
    }

    /// 终端表格（等宽列）；`color` 控制 ANSI 着色。
    pub fn to_table(&self, color: bool) -> String {
        let paint = |s: &str, code: &str| {
            if color {
                format!("\x1b[{code}m{s}\x1b[0m")
            } else {
                s.to_string()
            }
        };
        let id_w = self
            .results
            .iter()
            .map(|r| r.task_id.len())
            .max()
            .unwrap_or(4)
            .max(4);
        let mut out = String::new();
        out.push_str(&format!(
            "{:<id_w$}  {:<10} {:<9} {:<4} {:>13} {:>11} {:>5} {:>8}\n",
            "TASK", "CATEGORY", "STATUS", "PASS", "TOKENS in/out", "TOOLS(fail)", "TURNS", "MS"
        ));
        for r in &self.results {
            let pass = if r.passed {
                paint("ok", "32")
            } else {
                paint("FAIL", "31")
            };
            out.push_str(&format!(
                "{:<id_w$}  {:<10} {:<9} {:<4} {:>13} {:>11} {:>5} {:>8}\n",
                r.task_id,
                r.category.as_str(),
                r.status.as_deref().unwrap_or("-"),
                pass,
                format!("{}/{}", r.tokens_in, r.tokens_out),
                format!("{}({})", r.tool_calls, r.tool_failures),
                r.turns,
                r.duration_ms
            ));
        }
        let summary = format!(
            "{}/{} passed ({:.1}%) · tokens p50 {} p95 {} · duration p50 {} ms p95 {} ms · tool calls {} ({} failed)",
            self.passed,
            self.total,
            self.pass_rate * 100.0,
            self.tokens_total.p50,
            self.tokens_total.p95,
            self.duration_ms.p50,
            self.duration_ms.p95,
            self.tool_calls_total,
            self.tool_failures_total
        );
        out.push_str(&if self.all_passed() {
            paint(&summary, "32")
        } else {
            paint(&summary, "31")
        });
        out.push('\n');
        for f in &self.failures {
            out.push_str(&format!(
                "  {} {}: {}\n",
                paint("✗", "31"),
                f.task_id,
                f.reason
            ));
        }
        out
    }
}

fn failure_reason(r: &RunResult) -> String {
    if let Some(e) = &r.error {
        return e.clone();
    }
    let failed: Vec<String> = r
        .checks
        .iter()
        .filter(|c| !c.passed)
        .map(|c| format!("{} ({})", c.name, c.detail))
        .collect();
    if failed.is_empty() {
        "no failing check recorded".into()
    } else {
        failed.join("; ")
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 与 baseline 的比较结果。
///
/// 通过率与 token p50 只在**双方都有**的任务上计算：`--filter` 只跑子集时，缺席的任务不能算作失败，
/// 新增的任务也没有可比对象；两者分别列在 `missing_in_current` / `new_in_current`。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Comparison {
    /// 参与比较的任务数（两份报告的交集）。
    pub compared_tasks: u32,
    pub baseline_pass_rate: f64,
    pub current_pass_rate: f64,
    pub baseline_token_p50: u64,
    pub current_token_p50: u64,
    /// `(current - baseline) / baseline * 100`；baseline 为 0 时若 current > 0 记为 100。
    pub token_p50_delta_percent: f64,
    pub token_regression_percent: f64,
    pub newly_failed: Vec<String>,
    pub fixed: Vec<String>,
    pub missing_in_current: Vec<String>,
    pub new_in_current: Vec<String>,
    /// 触发回归判定的原因；空 = 无回归。
    pub regressions: Vec<String>,
}

impl Comparison {
    pub fn compute(baseline: &Report, current: &Report, token_regression_percent: f64) -> Self {
        let b: BTreeMap<&str, &RunResult> = baseline
            .results
            .iter()
            .map(|r| (r.task_id.as_str(), r))
            .collect();
        let c: BTreeMap<&str, &RunResult> = current
            .results
            .iter()
            .map(|r| (r.task_id.as_str(), r))
            .collect();
        let newly_failed: Vec<String> = c
            .iter()
            .filter(|(id, r)| !r.passed && b.get(*id).map(|x| x.passed).unwrap_or(false))
            .map(|(id, _)| id.to_string())
            .collect();
        let fixed: Vec<String> = c
            .iter()
            .filter(|(id, r)| r.passed && b.get(*id).map(|x| !x.passed).unwrap_or(false))
            .map(|(id, _)| id.to_string())
            .collect();
        let missing_in_current: Vec<String> = b
            .keys()
            .filter(|id| !c.contains_key(*id))
            .map(|s| s.to_string())
            .collect();
        let new_in_current: Vec<String> = c
            .keys()
            .filter(|id| !b.contains_key(*id))
            .map(|s| s.to_string())
            .collect();
        let common: Vec<&str> = c.keys().filter(|id| b.contains_key(*id)).copied().collect();
        let rate = |m: &BTreeMap<&str, &RunResult>| {
            if common.is_empty() {
                0.0
            } else {
                common.iter().filter(|id| m[*id].passed).count() as f64 / common.len() as f64
            }
        };
        let p50 = |m: &BTreeMap<&str, &RunResult>| {
            Distribution::of(common.iter().map(|id| m[*id].tokens_in + m[*id].tokens_out)).p50
        };
        let (baseline_pass_rate, current_pass_rate) = (rate(&b), rate(&c));
        let (bt, ct) = (p50(&b), p50(&c));
        let delta = if bt == 0 {
            if ct > 0 {
                100.0
            } else {
                0.0
            }
        } else {
            (ct as f64 - bt as f64) / bt as f64 * 100.0
        };
        let mut regressions = Vec::new();
        if current_pass_rate < baseline_pass_rate {
            regressions.push(format!(
                "pass rate dropped {:.1}% → {:.1}%",
                baseline_pass_rate * 100.0,
                current_pass_rate * 100.0
            ));
        }
        if !newly_failed.is_empty() {
            regressions.push(format!("newly failing: {}", newly_failed.join(", ")));
        }
        if delta > token_regression_percent {
            regressions.push(format!(
                "token p50 up {delta:.1}% ({bt} → {ct}), threshold {token_regression_percent}%"
            ));
        }
        Self {
            compared_tasks: common.len() as u32,
            baseline_pass_rate,
            current_pass_rate,
            baseline_token_p50: bt,
            current_token_p50: ct,
            token_p50_delta_percent: delta,
            token_regression_percent,
            newly_failed,
            fixed,
            missing_in_current,
            new_in_current,
            regressions,
        }
    }

    pub fn is_regression(&self) -> bool {
        !self.regressions.is_empty()
    }

    pub fn to_markdown(&self) -> String {
        let mut md = String::new();
        md.push_str(&format!(
            "Compared over {} task(s) present in both reports.\n\n| Metric | Baseline | Current |\n|---|---:|---:|\n| pass rate | {:.1}% | {:.1}% |\n| tokens p50 (in+out) | {} | {} ({:+.1}%) |\n\n",
            self.compared_tasks,
            self.baseline_pass_rate * 100.0,
            self.current_pass_rate * 100.0,
            self.baseline_token_p50,
            self.current_token_p50,
            self.token_p50_delta_percent
        ));
        let list = |title: &str, items: &[String]| {
            if items.is_empty() {
                String::new()
            } else {
                format!("- {title}: {}\n", items.join(", "))
            }
        };
        md.push_str(&list("newly failed", &self.newly_failed));
        md.push_str(&list("fixed", &self.fixed));
        md.push_str(&list("missing in current", &self.missing_in_current));
        md.push_str(&list("new in current", &self.new_in_current));
        if self.regressions.is_empty() {
            md.push_str("\n**No regression.**\n");
        } else {
            md.push_str("\n**Regression:**\n");
            for r in &self.regressions {
                md.push_str(&format!("- {r}\n"));
            }
        }
        md
    }

    pub fn to_terminal(&self, color: bool) -> String {
        let paint = |s: &str, code: &str| {
            if color {
                format!("\x1b[{code}m{s}\x1b[0m")
            } else {
                s.to_string()
            }
        };
        let mut out = format!(
            "baseline ({} common task(s)): pass {:.1}% → {:.1}% · tokens p50 {} → {} ({:+.1}%, threshold {}%)\n",
            self.compared_tasks,
            self.baseline_pass_rate * 100.0,
            self.current_pass_rate * 100.0,
            self.baseline_token_p50,
            self.current_token_p50,
            self.token_p50_delta_percent,
            self.token_regression_percent
        );
        if !self.fixed.is_empty() {
            out.push_str(&format!("  fixed: {}\n", self.fixed.join(", ")));
        }
        if !self.missing_in_current.is_empty() {
            out.push_str(&format!(
                "  missing in current: {}\n",
                self.missing_in_current.join(", ")
            ));
        }
        if !self.new_in_current.is_empty() {
            out.push_str(&format!(
                "  new in current: {}\n",
                self.new_in_current.join(", ")
            ));
        }
        if self.regressions.is_empty() {
            out.push_str(&paint("  no regression", "32"));
        } else {
            for r in &self.regressions {
                out.push_str(&paint(&format!("  REGRESSION: {r}"), "31"));
                out.push('\n');
            }
        }
        out.push('\n');
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(id: &str, passed: bool, tokens: u64, category: Category) -> RunResult {
        RunResult {
            task_id: id.into(),
            title: id.into(),
            category,
            tags: vec![],
            passed,
            status: Some("completed".into()),
            checks: vec![],
            tokens_in: tokens,
            tokens_out: 0,
            tool_calls: 2,
            tool_failures: 0,
            duration_ms: 100,
            turns: 2,
            error: None,
            compactions: 0,
            subagents: 0,
            tool_stats: BTreeMap::new(),
            final_text: String::new(),
            run_ids: vec![],
        }
    }

    #[test]
    fn percentile_is_nearest_rank() {
        let v = [10, 20, 30, 40, 50];
        assert_eq!(percentile(&v, 50.0), 30);
        assert_eq!(percentile(&v, 95.0), 50);
        assert_eq!(percentile(&[7], 50.0), 7);
        assert_eq!(percentile(&[], 50.0), 0);
    }

    #[test]
    fn report_aggregates_and_compares() {
        let base = Report::build(
            vec![
                result("a", true, 1000, Category::Bugfix),
                result("b", true, 2000, Category::Shell),
                result("c", false, 3000, Category::Shell),
            ],
            "replay",
            "m",
            Path::new("fx"),
        );
        assert_eq!(base.passed, 2);
        assert_eq!(base.by_category[&Category::Shell].passed, 1);
        assert_eq!(base.tokens_total.p50, 2000);
        assert_eq!(base.failures.len(), 1);

        let same = Comparison::compute(&base, &base, DEFAULT_TOKEN_REGRESSION_PERCENT);
        assert!(!same.is_regression(), "{same:?}");

        let worse = Report::build(
            vec![
                result("a", false, 1000, Category::Bugfix),
                result("b", true, 2600, Category::Shell),
                result("c", true, 3000, Category::Shell),
            ],
            "replay",
            "m",
            Path::new("fx"),
        );
        let cmp = Comparison::compute(&base, &worse, DEFAULT_TOKEN_REGRESSION_PERCENT);
        assert!(cmp.is_regression());
        assert_eq!(cmp.newly_failed, vec!["a".to_string()]);
        assert_eq!(cmp.fixed, vec!["c".to_string()]);
        assert!(
            cmp.regressions
                .iter()
                .any(|r| r.contains("token p50 up 30.0%")),
            "{:?}",
            cmp.regressions
        );
        // 通过率相同但 token 涨幅在阈值内：无回归。
        let mild = Report::build(
            vec![
                result("a", true, 1000, Category::Bugfix),
                result("b", true, 2100, Category::Shell),
                result("c", false, 3000, Category::Shell),
            ],
            "replay",
            "m",
            Path::new("fx"),
        );
        assert!(
            !Comparison::compute(&base, &mild, DEFAULT_TOKEN_REGRESSION_PERCENT).is_regression()
        );
        // 子集运行：只比较共有任务，缺席的任务不算失败。
        let subset = Report::build(
            vec![result("b", true, 2000, Category::Shell)],
            "replay",
            "m",
            Path::new("fx"),
        );
        let sub = Comparison::compute(&base, &subset, DEFAULT_TOKEN_REGRESSION_PERCENT);
        assert_eq!(sub.compared_tasks, 1);
        assert!(!sub.is_regression(), "{sub:?}");
        assert_eq!(sub.missing_in_current.len(), 2);
        let md = base.to_markdown(Some(&cmp));
        assert!(md.contains("## Baseline comparison"));
        assert!(md.contains("| bugfix | 1 | 1 | 100% |"));
        let table = base.to_table(false);
        assert!(table.contains("2/3 passed"));
        assert!(table.contains("FAIL"));
    }

    #[test]
    fn report_json_roundtrip_and_version_check() {
        let tmp = tempfile::tempdir().unwrap();
        let r = Report::build(
            vec![result("a", true, 1, Category::Explain)],
            "replay",
            "m",
            Path::new("fx"),
        );
        let p = tmp.path().join("r.json");
        std::fs::write(&p, r.to_json()).unwrap();
        let back = Report::load(&p).unwrap();
        assert_eq!(back.total, 1);
        let mut v: serde_json::Value = serde_json::from_str(&r.to_json()).unwrap();
        v["version"] = serde_json::json!(999);
        std::fs::write(&p, v.to_string()).unwrap();
        assert!(Report::load(&p)
            .unwrap_err()
            .to_string()
            .contains("version 999"));
    }
}
