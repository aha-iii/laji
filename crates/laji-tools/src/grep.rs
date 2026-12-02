use std::io::ErrorKind;
use std::path::Path;
use std::process::Stdio;

use async_trait::async_trait;
use globset::GlobBuilder;
use laji_core::{
    resolve_read_path, AgentResult, Tool, ToolDefinition, ToolInvocationResult, ToolKind,
    SEARCH_DEFAULT_MAX_RESULTS,
};
use serde::Deserialize;
use tokio::process::Command;

use crate::limits::{clamp_max_results, RG_SKIP_GLOBS};
use crate::walk::{looks_binary, relative, walker};
use crate::{err_output, ok_output, parse_args};

const DEFAULT_MAX_RESULTS: u32 = SEARCH_DEFAULT_MAX_RESULTS;
/// 单文件超过此大小不参与回退搜索（rg 无此限制，因其按流处理）。
const FALLBACK_MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;

pub struct GrepTool;

#[derive(Deserialize)]
struct Args {
    pattern: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    glob: Option<String>,
    #[serde(default)]
    max_results: Option<u32>,
    #[serde(default)]
    case_insensitive: Option<bool>,
}

#[async_trait]
impl Tool for GrepTool {
    fn name(&self) -> &str {
        "builtin:grep"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Search file contents with a regex (ripgrep semantics, respects .gitignore). Output: `path:line:text`.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Rust/RE2-style regex" },
                    "path": { "type": "string", "description": "Subdirectory or file to search (default: root)" },
                    "glob": { "type": "string", "description": "Only files matching this glob, e.g. `*.rs`" },
                    "max_results": { "type": "integer", "description": "Max matching lines (default 50)" },
                    "case_insensitive": { "type": "boolean" }
                },
                "required": ["pattern"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        let args: Args = parse_args(arguments_json)?;
        let root = match &args.path {
            Some(p) => resolve_read_path(workspace, p)?,
            None => workspace.to_path_buf(),
        };
        let max = clamp_max_results(args.max_results, DEFAULT_MAX_RESULTS);

        match run_rg(&args, &root, workspace, max).await {
            Ok(r) => Ok(r),
            Err(RgUnavailable) => native_search(&args, &root, workspace, max),
        }
    }
}

/// `rg` 不在 PATH 时的标记；其它 rg 错误已在 `run_rg` 内转为工具输出。
struct RgUnavailable;

async fn run_rg(
    args: &Args,
    root: &Path,
    workspace: &Path,
    max: usize,
) -> Result<ToolInvocationResult, RgUnavailable> {
    crate::tool_progress::publish_tool_progress("searching", "ripgrep", 0, 0);
    let mut cmd = Command::new("rg");
    cmd.arg("--line-number")
        .arg("--no-heading")
        .arg("--color=never")
        .arg("--max-count")
        .arg(max.to_string())
        .arg("--max-columns")
        .arg("500")
        .arg("--regexp")
        .arg(&args.pattern)
        .current_dir(workspace)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if args.case_insensitive.unwrap_or(false) {
        cmd.arg("--ignore-case");
    }
    for skip in RG_SKIP_GLOBS {
        cmd.arg("--glob").arg(*skip);
    }
    if let Some(g) = &args.glob {
        cmd.arg("--glob").arg(g);
    }
    cmd.arg("--").arg(root);

    let output = match cmd.output().await {
        Ok(o) => o,
        Err(e) if e.kind() == ErrorKind::NotFound => return Err(RgUnavailable),
        Err(e) => return Ok(err_output(format!("rg failed to start: {e}"))),
    };
    if output.status.code() == Some(1) {
        return Ok(ok_output("no matches".into()));
    }
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Ok(err_output(format!("rg error: {}", err.trim())));
    }
    // rg 以绝对路径输出（因为传了绝对 root）；改写为相对 workspace。
    let prefix = format!("{}/", workspace.display());
    let text = String::from_utf8_lossy(&output.stdout);
    let mut lines: Vec<String> = text
        .lines()
        .map(|l| l.strip_prefix(&prefix).unwrap_or(l).to_string())
        .collect();
    let total = lines.len();
    lines.truncate(max);
    let mut out = lines.join("\n");
    if total > max {
        out.push_str(&format!("\n[... {} more lines ...]", total - max));
    }
    Ok(ok_output(out))
}

/// 纯 Rust 回退：功能子集（无多行、无 PCRE），保证无 rg 的环境也能工作。
fn native_search(
    args: &Args,
    root: &Path,
    workspace: &Path,
    max: usize,
) -> AgentResult<ToolInvocationResult> {
    let re = match regex::RegexBuilder::new(&args.pattern)
        .case_insensitive(args.case_insensitive.unwrap_or(false))
        .build()
    {
        Ok(r) => r,
        Err(e) => return Ok(err_output(format!("invalid regex: {e}"))),
    };
    let glob = match &args.glob {
        Some(g) => {
            let pat = if g.contains('/') {
                g.clone()
            } else {
                format!("**/{g}")
            };
            match GlobBuilder::new(&pat).literal_separator(true).build() {
                Ok(g) => Some(g.compile_matcher()),
                Err(e) => return Ok(err_output(format!("invalid glob: {e}"))),
            }
        }
        None => None,
    };

    crate::tool_progress::publish_tool_progress("searching", "scanning files", 0, 0);
    let mut out = Vec::new();
    let mut total = 0usize;
    let mut files_scanned = 0usize;
    'files: for entry in walker(root, None).flatten() {
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        files_scanned += 1;
        if files_scanned % 64 == 0 {
            crate::tool_progress::publish_tool_progress(
                "searching",
                format!("scanned {files_scanned} files"),
                files_scanned as u32,
                0,
            );
        }
        if entry
            .metadata()
            .map(|m| m.len() > FALLBACK_MAX_FILE_BYTES)
            .unwrap_or(true)
        {
            continue;
        }
        let rel = relative(workspace, entry.path());
        if let Some(g) = &glob {
            if !g.is_match(&rel) {
                continue;
            }
        }
        let Ok(bytes) = std::fs::read(entry.path()) else {
            continue;
        };
        if looks_binary(&bytes) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        for (i, line) in text.lines().enumerate() {
            if re.is_match(line) {
                total += 1;
                if out.len() < max {
                    let shown: String = line.chars().take(500).collect();
                    out.push(format!("{rel}:{}:{shown}", i + 1));
                } else {
                    break 'files;
                }
            }
        }
    }
    if out.is_empty() {
        return Ok(ok_output("no matches".into()));
    }
    let mut s = out.join("\n");
    if total > max {
        s.push_str("\n[... more matches omitted; raise max_results or narrow path/glob ...]");
    }
    Ok(ok_output(s))
}
