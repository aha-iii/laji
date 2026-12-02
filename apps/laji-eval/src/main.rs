//! # laji-eval
//!
//! 评测 harness 的命令行入口；全部逻辑在 `laji-eval` 库 crate。
//!
//! 退出码：`0` 全部通过且无回归；`1` 有任务失败或相对 baseline 回归；`2` 参数 / fixture / 文件错误。

use std::io::IsTerminal;
use std::path::{Path, PathBuf};

use clap::{Parser, Subcommand, ValueEnum};
use laji_core::{load_config_file, ModelConfig};
use laji_eval::{
    load_fixtures, Comparison, Fixture, ModelSource, Report, RunOptions,
    DEFAULT_TOKEN_REGRESSION_PERCENT,
};

/// 默认 fixture 目录（相对当前目录；`scripts/eval-replay.sh` 会先 cd 到仓库根）。
const DEFAULT_FIXTURES: &str = "eval/fixtures";
/// 默认输出目录（在系统临时目录下）。
const DEFAULT_OUT_SUBDIR: &str = "nerve-eval";
/// 默认并发任务数。
const DEFAULT_JOBS: usize = 1;
/// Replay 模式默认录制 slug。
const DEFAULT_REPLAY_SLUG: &str = "default";

const EXIT_FAILED: i32 = 1;
const EXIT_USAGE: i32 = 2;

#[derive(Parser)]
#[command(name = "laji-eval", version, about = "Laji evaluation harness")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Clone, Copy, ValueEnum)]
enum ModelArg {
    Live,
    Replay,
    Record,
}

#[derive(Clone, Copy, ValueEnum)]
enum ColorArg {
    Auto,
    Always,
    Never,
}

#[derive(Subcommand)]
enum Cmd {
    /// 运行 fixture 任务并输出报告
    Run {
        #[arg(long, default_value = DEFAULT_FIXTURES)]
        fixtures: PathBuf,
        /// 只跑 id 或 tag 匹配的任务；可重复
        #[arg(long)]
        filter: Vec<String>,
        #[arg(long, value_enum, default_value_t = ModelArg::Replay)]
        model: ModelArg,
        /// replay / record 的录制文件名（`replay/<slug>.jsonl`）；record 缺省用 model_id
        #[arg(long)]
        replay_slug: Option<String>,
        /// live / record 的 provider（缺省读 config.toml，与 daemon 一致）
        #[arg(long)]
        provider: Option<String>,
        /// live / record 的 model_id（缺省读 config.toml）
        #[arg(long)]
        model_id: Option<String>,
        #[arg(long, default_value_t = DEFAULT_JOBS)]
        jobs: usize,
        /// 报告输出目录（report.json / report.md）
        #[arg(long)]
        out: Option<PathBuf>,
        /// 与该 report.json 比较：通过率下降或 token p50 上升超过阈值 → 退出码 1
        #[arg(long)]
        baseline: Option<PathBuf>,
        /// token p50 允许的上涨百分比
        #[arg(long, default_value_t = DEFAULT_TOKEN_REGRESSION_PERCENT)]
        token_regression_percent: f64,
        /// 隔离目录 / 共享 cargo target 的父目录（缺省系统临时目录）
        #[arg(long)]
        tmp_root: Option<PathBuf>,
        /// 保留隔离目录供排查
        #[arg(long)]
        keep_workspaces: bool,
        /// replay：通过后把观测到的请求摘要写回录制文件（手写录制首次运行后封印）
        #[arg(long)]
        seal_replays: bool,
        /// replay：忽略已有指纹（配合 --seal-replays 重新封印内容已改的录制）
        #[arg(long)]
        no_strict: bool,
        #[arg(long, value_enum, default_value_t = ColorArg::Auto)]
        color: ColorArg,
    },
    /// 列出 fixture
    List {
        #[arg(long, default_value = DEFAULT_FIXTURES)]
        fixtures: PathBuf,
        #[arg(long)]
        filter: Vec<String>,
    },
    /// 显示一个 fixture 的定义与录制概况
    Show {
        task: String,
        #[arg(long, default_value = DEFAULT_FIXTURES)]
        fixtures: PathBuf,
    },
    /// 比较两份 report.json（a = baseline，b = current）
    Diff {
        a: PathBuf,
        b: PathBuf,
        #[arg(long, default_value_t = DEFAULT_TOKEN_REGRESSION_PERCENT)]
        token_regression_percent: f64,
        #[arg(long, value_enum, default_value_t = ColorArg::Auto)]
        color: ColorArg,
    },
}

fn use_color(c: ColorArg) -> bool {
    match c {
        ColorArg::Always => true,
        ColorArg::Never => false,
        ColorArg::Auto => std::io::stdout().is_terminal() && std::env::var_os("NO_COLOR").is_none(),
    }
}

fn select(fixtures: Vec<Fixture>, filters: &[String]) -> Vec<Fixture> {
    if filters.is_empty() {
        return fixtures;
    }
    fixtures
        .into_iter()
        .filter(|f| filters.iter().any(|flt| f.matches_filter(flt)))
        .collect()
}

fn model_config(provider: Option<String>, model_id: Option<String>) -> ModelConfig {
    // config.toml 缺失或损坏时用内置默认；与 daemon 一样，provider / model_id 不是 secret。
    // 走与 daemon 相同的路由：未指定 → `[model.routing].default`（旧配置即 `[model]`）；
    // 显式 provider / model_id 直连。路由表非法时退回内置默认，不让评测因配置错误中止。
    let section = load_config_file().map(|c| c.model).unwrap_or_default();
    let router = laji_core::ModelRouter::from_section(&section, laji_model::builtin_price_table())
        .unwrap_or_default();
    router
        .resolve(&laji_core::ModelRequest {
            provider: provider.unwrap_or_default(),
            model_id: model_id.unwrap_or_default(),
            ..Default::default()
        })
        .unwrap_or_else(|_| router.default_profile().clone())
}

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "warn,laji_eval=info".into()),
        )
        .with_writer(std::io::stderr)
        .with_ansi(std::io::stderr().is_terminal())
        .init();
    let cli = Cli::parse();
    let code = match cli.cmd {
        Cmd::Run {
            fixtures,
            filter,
            model,
            replay_slug,
            provider,
            model_id,
            jobs,
            out,
            baseline,
            token_regression_percent,
            tmp_root,
            keep_workspaces,
            seal_replays,
            no_strict,
            color,
        } => {
            let tmp_root = tmp_root.unwrap_or_else(std::env::temp_dir);
            // 在 tokio runtime 启动前设置进程环境（set_var 要求单线程阶段）。
            laji_eval::prepare_process_env(&tmp_root);
            let model_source = match model {
                ModelArg::Live => ModelSource::Live,
                ModelArg::Replay => ModelSource::Replay {
                    slug: replay_slug
                        .clone()
                        .unwrap_or_else(|| DEFAULT_REPLAY_SLUG.to_string()),
                    strict: !no_strict,
                },
                ModelArg::Record => ModelSource::Record { slug: replay_slug },
            };
            let opts = RunOptions {
                model_source,
                model: model_config(provider, model_id),
                tmp_root: tmp_root.clone(),
                keep_workspaces,
                seal_replays,
            };
            let out = out.unwrap_or_else(|| tmp_root.join(DEFAULT_OUT_SUBDIR));
            let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
            rt.block_on(run(
                &fixtures,
                &filter,
                opts,
                jobs,
                &out,
                baseline.as_deref(),
                token_regression_percent,
                use_color(color),
            ))
        }
        Cmd::List { fixtures, filter } => list(&fixtures, &filter),
        Cmd::Show { task, fixtures } => show(&fixtures, &task),
        Cmd::Diff {
            a,
            b,
            token_regression_percent,
            color,
        } => diff(&a, &b, token_regression_percent, use_color(color)),
    };
    std::process::exit(code);
}

#[allow(clippy::too_many_arguments)]
async fn run(
    fixtures_dir: &Path,
    filters: &[String],
    opts: RunOptions,
    jobs: usize,
    out: &Path,
    baseline: Option<&Path>,
    token_regression_percent: f64,
    color: bool,
) -> i32 {
    let fixtures = match load_fixtures(fixtures_dir) {
        Ok(f) => select(f, filters),
        Err(e) => {
            eprintln!("error: {e}");
            return EXIT_USAGE;
        }
    };
    if fixtures.is_empty() {
        eprintln!(
            "error: no fixtures in {} matching {:?}",
            fixtures_dir.display(),
            filters
        );
        return EXIT_USAGE;
    }
    let baseline_report = match baseline {
        Some(p) => match Report::load(p) {
            Ok(r) => Some(r),
            Err(e) => {
                eprintln!("error: {e}");
                return EXIT_USAGE;
            }
        },
        None => None,
    };
    if let Err(e) = std::fs::create_dir_all(out) {
        eprintln!("error: cannot create {}: {e}", out.display());
        return EXIT_USAGE;
    }

    eprintln!(
        "running {} task(s) with model={} jobs={} out={}",
        fixtures.len(),
        opts.model_source.label(),
        jobs,
        out.display()
    );
    let results = laji_eval::run_all(&fixtures, &opts, jobs).await;
    // 回放没有真实模型：报告里标注录制 slug，而不是 config.toml 的默认 model_id。
    let model_label = match &opts.model_source {
        ModelSource::Replay { slug, .. } => format!("replay/{slug}"),
        _ => opts.model.model_id.clone(),
    };
    let report = Report::build(
        results,
        opts.model_source.label(),
        &model_label,
        fixtures_dir,
    );
    let comparison = baseline_report
        .as_ref()
        .map(|b| Comparison::compute(b, &report, token_regression_percent));

    let json_path = out.join("report.json");
    let md_path = out.join("report.md");
    if let Err(e) = std::fs::write(&json_path, report.to_json()) {
        eprintln!("error: cannot write {}: {e}", json_path.display());
        return EXIT_USAGE;
    }
    if let Err(e) = std::fs::write(&md_path, report.to_markdown(comparison.as_ref())) {
        eprintln!("error: cannot write {}: {e}", md_path.display());
        return EXIT_USAGE;
    }

    print!("{}", report.to_table(color));
    if let Some(c) = &comparison {
        print!("{}", c.to_terminal(color));
    }
    println!("report: {} / {}", json_path.display(), md_path.display());

    let regression = comparison
        .as_ref()
        .map(|c| c.is_regression())
        .unwrap_or(false);
    if report.all_passed() && !regression {
        0
    } else {
        EXIT_FAILED
    }
}

fn list(fixtures_dir: &Path, filters: &[String]) -> i32 {
    let fixtures = match load_fixtures(fixtures_dir) {
        Ok(f) => select(f, filters),
        Err(e) => {
            eprintln!("error: {e}");
            return EXIT_USAGE;
        }
    };
    let id_w = fixtures
        .iter()
        .map(|f| f.task.id.len())
        .max()
        .unwrap_or(4)
        .max(4);
    println!(
        "{:<id_w$}  {:<10} {:<9} {:<7} {:<24} TITLE",
        "ID", "CATEGORY", "MODE", "REPLAYS", "TAGS"
    );
    for f in &fixtures {
        let replays = std::fs::read_dir(f.dir.join(laji_eval::task::REPLAY_DIR))
            .map(|rd| {
                rd.flatten()
                    .filter(|e| e.path().extension().is_some_and(|x| x == "jsonl"))
                    .count()
            })
            .unwrap_or(0);
        println!(
            "{:<id_w$}  {:<10} {:<9} {:<7} {:<24} {}",
            f.task.id,
            f.task.category.as_str(),
            f.task.approval_mode.as_str(),
            replays,
            f.task.tags.join(","),
            f.task.title
        );
    }
    println!("{} fixture(s)", fixtures.len());
    0
}

fn show(fixtures_dir: &Path, task: &str) -> i32 {
    let fixtures = match load_fixtures(fixtures_dir) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("error: {e}");
            return EXIT_USAGE;
        }
    };
    let Some(f) = fixtures.iter().find(|f| f.task.id == task) else {
        eprintln!("error: no fixture `{task}` in {}", fixtures_dir.display());
        return EXIT_USAGE;
    };
    println!("dir: {}", f.dir.display());
    println!("id: {}\ntitle: {}\ncategory: {}\napproval_mode: {} (effective {:?})\ntimeout_s: {}\ntags: {}",
        f.task.id, f.task.title, f.task.category.as_str(), f.task.approval_mode.as_str(),
        f.effective_approval_mode(), f.task.timeout_s, f.task.tags.join(","));
    let b = f.task.budget.to_run_budget();
    println!(
        "budget: max_tool_calls={} max_output_tokens={} max_wall_seconds={}",
        b.max_tool_calls, b.max_output_tokens, b.max_wall_seconds
    );
    println!("\nprompt:\n{}\n", f.task.prompt.trim_end());
    println!("checks:");
    let c = &f.check;
    println!("  expect_status = {}", c.expect_status.as_str());
    if let Some(code) = &c.error_code {
        println!("  error_code = {code}");
    }
    if c.no_write {
        println!("  no_write = true");
    }
    if let Some(n) = c.max_tool_calls {
        println!("  max_tool_calls = {n}");
    }
    if let Some(n) = c.tool_failures {
        println!("  tool_failures = {n}");
    }
    for s in &c.output_contains {
        println!("  output_contains {s:?}");
    }
    if !c.output_contains_any.is_empty() {
        println!("  output_contains_any {:?}", c.output_contains_any);
    }
    for x in &c.file_equals {
        println!(
            "  file_equals {} <- {}",
            x.path,
            x.expected_file.clone().unwrap_or_else(|| "<inline>".into())
        );
    }
    if let Some(n) = c.subagents {
        println!("  subagents = {n}");
    }
    for x in &c.file_contains {
        println!("  file_contains {} {:?}", x.path, x.text);
    }
    for x in &c.file_not_contains {
        println!("  file_not_contains {} {:?}", x.path, x.text);
    }
    for x in &c.file_matches_regex {
        println!("  file_matches_regex {} /{}/", x.path, x.regex);
    }
    for x in &c.file_absent {
        println!("  file_absent {}", x.path);
    }
    for x in &c.command {
        println!(
            "  command `{}` cwd={} timeout={}s{}",
            x.run,
            x.cwd.clone().unwrap_or_else(|| ".".into()),
            x.timeout_s,
            x.requires
                .as_ref()
                .map(|r| format!(" requires={r}"))
                .unwrap_or_default()
        );
    }
    println!("\nreplays:");
    match std::fs::read_dir(f.dir.join(laji_eval::task::REPLAY_DIR)) {
        Ok(rd) => {
            let mut any = false;
            for e in rd.flatten() {
                let p = e.path();
                if p.extension().is_some_and(|x| x == "jsonl") {
                    any = true;
                    match laji_eval::load_replay(&p) {
                        Ok(recs) => {
                            let sealed = recs.iter().filter(|r| r.digest.is_some()).count();
                            let tool_calls = recs
                                .iter()
                                .flat_map(|r| r.chunks.iter())
                                .filter(|c| matches!(c, laji_eval::RecordedChunk::ToolCall { .. }))
                                .count();
                            println!(
                                "  {}: {} call(s), {} sealed, {} tool call(s)",
                                p.file_name().unwrap_or_default().to_string_lossy(),
                                recs.len(),
                                sealed,
                                tool_calls
                            );
                        }
                        Err(e) => println!("  {}: invalid ({e})", p.display()),
                    }
                }
            }
            if !any {
                println!("  (none)");
            }
        }
        Err(_) => println!("  (none)"),
    }
    0
}

fn diff(a: &Path, b: &Path, token_regression_percent: f64, color: bool) -> i32 {
    let (base, cur) = match (Report::load(a), Report::load(b)) {
        (Ok(x), Ok(y)) => (x, y),
        (Err(e), _) | (_, Err(e)) => {
            eprintln!("error: {e}");
            return EXIT_USAGE;
        }
    };
    let cmp = Comparison::compute(&base, &cur, token_regression_percent);
    print!("{}", cmp.to_terminal(color));
    if cmp.is_regression() {
        EXIT_FAILED
    } else {
        0
    }
}
