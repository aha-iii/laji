//! 归档文件元数据（不递归读内容）。

use laji_core::ArchiveFormat;

pub fn classify_archive_format(ext: &str) -> Option<ArchiveFormat> {
    match ext.trim_start_matches('.').to_ascii_lowercase().as_str() {
        "zip" => Some(ArchiveFormat::Zip),
        "tar" => Some(ArchiveFormat::Tar),
        "tgz" | "tar.gz" => Some(ArchiveFormat::TarGz),
        "gz" if ext.to_ascii_lowercase().ends_with(".tar.gz") => Some(ArchiveFormat::TarGz),
        _ => None,
    }
}

pub fn archive_metadata_line(path: &str, format: ArchiveFormat, bytes: u64) -> String {
    let fmt = match format {
        ArchiveFormat::Zip => "zip",
        ArchiveFormat::Tar => "tar",
        ArchiveFormat::TarGz | ArchiveFormat::Tgz => "tar.gz",
        ArchiveFormat::Unknown => "archive",
    };
    format!(
        "- `{path}`: {fmt} archive ({bytes} bytes); not inlined — use `builtin:extract_archive` or `builtin:run_terminal`"
    )
}
