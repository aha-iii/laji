//! `builtin:extract_archive`：解压 zip/tar/tgz 到 workspace 内 gitignore 目录。

use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};

use async_trait::async_trait;
use laji_core::{
    resolve_in_workspace, resolve_write_path, AgentResult, ArchiveFormat, ArchiveToolsSection,
    MediaKind, Tool,
    ToolDefinition, ToolInvocationResult, ToolKind,
};
use laji_media::classify_path;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::{err_output, ok_output, parse_args};

pub struct ExtractArchiveTool {
    cfg: ArchiveToolsSection,
}

impl ExtractArchiveTool {
    pub fn new(cfg: ArchiveToolsSection) -> Self {
        Self { cfg }
    }
}

#[derive(Deserialize)]
struct Args {
    path: String,
    #[serde(default)]
    dest: Option<String>,
}

#[async_trait]
impl Tool for ExtractArchiveTool {
    fn name(&self) -> &str {
        "builtin:extract_archive"
    }

    fn definition(&self) -> ToolDefinition {
        ToolDefinition {
            name: self.name().into(),
            description: "Extract a zip/tar/tgz archive inside the workspace to a directory (default under .laji/extract/). Does not inject file contents into context — use glob/read_file after.".into(),
            parameters_schema: serde_json::json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Archive path relative to workspace" },
                    "dest": { "type": "string", "description": "Optional output directory (relative to workspace)" }
                },
                "required": ["path"]
            }),
            kind: ToolKind::ReadOnly,
        }
    }

    async fn invoke(
        &self,
        arguments_json: &str,
        workspace: &Path,
    ) -> AgentResult<ToolInvocationResult> {
        if !self.cfg.enabled {
            return Ok(err_output(
                "extract_archive is disabled in config ([tools.archive].enabled = false)",
            ));
        }
        let args: Args = parse_args(arguments_json)?;
        let archive_path = resolve_in_workspace(workspace, &args.path)?;
        if !archive_path.is_file() {
            return Ok(err_output(format!("{} is not a file", args.path)));
        }
        let kind = classify_path(workspace, &args.path, None)
            .map_err(|e| laji_core::AgentError::Tool(e))?;
        let format = match kind {
            MediaKind::Archive { format } => format,
            _ => {
                return Ok(err_output(format!(
                    "{} is not a supported archive (zip/tar/tgz)",
                    args.path
                )));
            }
        };

        let dest_rel = args
            .dest
            .unwrap_or_else(|| default_dest_dir(&self.cfg, &args.path));
        let dest_abs = resolve_write_path(workspace, &dest_rel)?;
        if dest_abs.exists() {
            std::fs::remove_dir_all(&dest_abs)
                .map_err(|e| laji_core::AgentError::Tool(format!("clear dest {dest_rel}: {e}")))?;
        }
        std::fs::create_dir_all(&dest_abs)
            .map_err(|e| laji_core::AgentError::Tool(format!("create dest {dest_rel}: {e}")))?;

        let bytes = std::fs::read(&archive_path)
            .map_err(|e| laji_core::AgentError::Tool(format!("read {}: {e}", args.path)))?;

        let (files, total_bytes) = match format {
            ArchiveFormat::Zip => extract_zip(&bytes, &dest_abs, workspace, &self.cfg)?,
            ArchiveFormat::Tar => extract_tar_plain(&bytes, &dest_abs, workspace, &self.cfg)?,
            ArchiveFormat::TarGz | ArchiveFormat::Tgz => {
                extract_tar_gz(&bytes, &dest_abs, workspace, &self.cfg)?
            }
            ArchiveFormat::Unknown => {
                return Ok(err_output(format!(
                    "unsupported archive format for {}",
                    args.path
                )));
            }
        };

        Ok(ok_output(format!(
            "Extracted `{path}` → `{dest_rel}` ({files} files, {total_bytes} bytes). Use builtin:glob / builtin:read_file on `{dest_rel}` — contents are not inlined.",
            path = args.path,
            dest_rel = dest_rel.replace('\\', "/"),
        )))
    }
}

fn default_dest_dir(cfg: &ArchiveToolsSection, path: &str) -> String {
    let mut h = Sha256::new();
    h.update(path.as_bytes());
    let digest = format!("{:x}", h.finalize());
    let sub = cfg.extract_subdir.trim().trim_matches('/');
    format!("{sub}/{digest}")
}

fn extract_zip(
    bytes: &[u8],
    dest: &Path,
    workspace: &Path,
    cfg: &ArchiveToolsSection,
) -> AgentResult<(u32, u64)> {
    let cursor = Cursor::new(bytes);
    let mut archive = zip::ZipArchive::new(cursor)
        .map_err(|e| laji_core::AgentError::Tool(format!("open zip: {e}")))?;
    let mut files = 0u32;
    let mut total = 0u64;
    for i in 0..archive.len() {
        if files >= cfg.max_extracted_files {
            return Err(laji_core::AgentError::Tool(format!(
                "extract stopped: more than {} files",
                cfg.max_extracted_files
            )));
        }
        let mut entry = archive
            .by_index(i)
            .map_err(|e| laji_core::AgentError::Tool(format!("zip entry {i}: {e}")))?;
        if entry.name().ends_with('/') {
            continue;
        }
        let safe = safe_entry_path(entry.name())?;
        let out = dest.join(&safe);
        ensure_under(dest, &out)?;
        ensure_under(workspace, &out)?;
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                laji_core::AgentError::Tool(format!("mkdir {}: {e}", out.display()))
            })?;
        }
        let mut buf = Vec::new();
        entry
            .read_to_end(&mut buf)
            .map_err(|e| laji_core::AgentError::Tool(format!("read zip entry: {e}")))?;
        total += buf.len() as u64;
        if total > cfg.max_extracted_bytes {
            return Err(laji_core::AgentError::Tool(format!(
                "extract stopped: exceeds max_extracted_bytes ({})",
                cfg.max_extracted_bytes
            )));
        }
        std::fs::write(&out, &buf)
            .map_err(|e| laji_core::AgentError::Tool(format!("write {}: {e}", out.display())))?;
        files += 1;
    }
    Ok((files, total))
}

fn extract_tar_plain(
    bytes: &[u8],
    dest: &Path,
    workspace: &Path,
    cfg: &ArchiveToolsSection,
) -> AgentResult<(u32, u64)> {
    let mut archive = tar::Archive::new(Cursor::new(bytes));
    let entries = archive
        .entries()
        .map_err(|e| laji_core::AgentError::Tool(format!("read tar entries: {e}")))?;
    extract_tar_loop(entries, dest, workspace, cfg)
}

fn extract_tar_gz(
    bytes: &[u8],
    dest: &Path,
    workspace: &Path,
    cfg: &ArchiveToolsSection,
) -> AgentResult<(u32, u64)> {
    let gz = flate2::read::GzDecoder::new(Cursor::new(bytes));
    let mut archive = tar::Archive::new(gz);
    let entries = archive
        .entries()
        .map_err(|e| laji_core::AgentError::Tool(format!("read tar.gz entries: {e}")))?;
    extract_tar_loop(entries, dest, workspace, cfg)
}

fn extract_tar_loop<R: Read>(
    entries: tar::Entries<'_, R>,
    dest: &Path,
    workspace: &Path,
    cfg: &ArchiveToolsSection,
) -> AgentResult<(u32, u64)> {
    let mut files = 0u32;
    let mut total = 0u64;
    for entry in entries {
        let mut entry =
            entry.map_err(|e| laji_core::AgentError::Tool(format!("tar entry: {e}")))?;
        let path = entry
            .path()
            .map_err(|e| laji_core::AgentError::Tool(format!("tar path: {e}")))?;
        if entry.header().entry_type().is_dir() {
            continue;
        }
        let safe = safe_entry_path(path.to_string_lossy().as_ref())?;
        let out = dest.join(&safe);
        ensure_under(dest, &out)?;
        ensure_under(workspace, &out)?;
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                laji_core::AgentError::Tool(format!("mkdir {}: {e}", out.display()))
            })?;
        }
        let mut buf = Vec::new();
        entry
            .read_to_end(&mut buf)
            .map_err(|e| laji_core::AgentError::Tool(format!("read tar entry: {e}")))?;
        total += buf.len() as u64;
        if total > cfg.max_extracted_bytes {
            return Err(laji_core::AgentError::Tool(format!(
                "extract stopped: exceeds max_extracted_bytes ({})",
                cfg.max_extracted_bytes
            )));
        }
        files += 1;
        if files > cfg.max_extracted_files {
            return Err(laji_core::AgentError::Tool(format!(
                "extract stopped: more than {} files",
                cfg.max_extracted_files
            )));
        }
        std::fs::write(&out, &buf)
            .map_err(|e| laji_core::AgentError::Tool(format!("write {}: {e}", out.display())))?;
    }
    Ok((files, total))
}

fn safe_entry_path(raw: &str) -> AgentResult<PathBuf> {
    let p = Path::new(raw);
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::Normal(s) => {
                if s.is_empty() || s == "." || s == ".." {
                    return Err(laji_core::AgentError::Tool(format!(
                        "unsafe archive path: {raw:?}"
                    )));
                }
                out.push(s);
            }
            Component::CurDir => {}
            _ => {
                return Err(laji_core::AgentError::Tool(format!(
                    "unsafe archive path: {raw:?}"
                )));
            }
        }
    }
    if out.as_os_str().is_empty() {
        return Err(laji_core::AgentError::Tool(format!(
            "empty archive entry path: {raw:?}"
        )));
    }
    Ok(out)
}

fn ensure_under(base: &Path, target: &Path) -> AgentResult<()> {
    let base = base.canonicalize().unwrap_or_else(|_| base.to_path_buf());
    let target = if target.exists() {
        target
            .canonicalize()
            .unwrap_or_else(|_| target.to_path_buf())
    } else {
        target.to_path_buf()
    };
    if !target.starts_with(&base) {
        return Err(laji_core::AgentError::Tool(format!(
            "path escape: {} outside {}",
            target.display(),
            base.display()
        )));
    }
    Ok(())
}
