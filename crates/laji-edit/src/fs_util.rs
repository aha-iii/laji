//! 文件系统原语：单文件原子写入。

use std::io::{self, Write};
use std::path::Path;

pub(crate) fn atomic_write(target: &Path, bytes: &[u8]) -> io::Result<()> {
    atomic_write_checked(target, bytes, || Ok(()))
}

/// Create the temporary file exclusively in the destination directory. A
/// colliding filename must never truncate an existing file, even on error.
fn stage(target: &Path, bytes: &[u8]) -> io::Result<tempfile::NamedTempFile> {
    let parent = target.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "target has no parent directory",
        )
    })?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".nerve-tmp-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = match std::fs::metadata(target) {
            Ok(_) => 0o600,
            Err(e) if e.kind() == io::ErrorKind::NotFound => 0o666,
            Err(e) => return Err(e),
        };
        builder.permissions(std::fs::Permissions::from_mode(mode));
    }
    let mut tmp = builder.tempfile_in(parent)?;
    tmp.write_all(bytes)?;
    #[cfg(unix)]
    if let Ok(meta) = std::fs::metadata(target) {
        tmp.as_file().set_permissions(meta.permissions())?;
    }
    Ok(tmp)
}

pub(crate) fn atomic_write_checked(
    target: &Path,
    bytes: &[u8],
    check: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    let tmp = stage(target, bytes)?;
    check()?;
    tmp.persist(target).map(|_| ()).map_err(|e| e.error)
}

/// The filesystem checks absence as part of publishing the staged file.
pub(crate) fn atomic_create(target: &Path, bytes: &[u8]) -> io::Result<()> {
    stage(target, bytes)?
        .persist_noclobber(target)
        .map(|_| ())
        .map_err(|e| e.error)
}

pub(crate) fn rename_to_vacant(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(any(target_os = "macos", target_os = "linux", target_os = "android"))]
    {
        use rustix::fs::{renameat_with, RenameFlags, CWD};
        renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE)?;
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "android")))]
    {
        // Retain the caller's last-moment destination check on other platforms.
        std::fs::rename(from, to)
    }
}

/// 读取文件；不存在返回 `Ok(None)`，目录或其它错误返回 `Err`。
pub(crate) fn read_optional(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_dir() => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "is a directory",
        )),
        Ok(_) => std::fs::read(path).map(Some),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// 与 `read_file` 工具一致的二进制判定：前 8 KiB 含 NUL。
pub(crate) fn looks_binary(bytes: &[u8]) -> bool {
    let probe = bytes.len().min(8 * 1024);
    bytes[..probe].contains(&0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publishing_a_new_file_never_replaces_a_competing_creation() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("new.txt");
        atomic_create(&target, b"winner").unwrap();
        assert_eq!(
            atomic_create(&target, b"lost").unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"winner");
        assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 1);
    }

    #[test]
    #[cfg(any(target_os = "macos", target_os = "linux", target_os = "android"))]
    fn rename_refuses_a_destination_created_after_preflight() {
        let tmp = tempfile::tempdir().unwrap();
        let from = tmp.path().join("a");
        let to = tmp.path().join("b");
        std::fs::write(&from, b"source").unwrap();
        std::fs::write(&to, b"winner").unwrap();
        assert_eq!(
            rename_to_vacant(&from, &to).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(std::fs::read(&to).unwrap(), b"winner");
        assert_eq!(std::fs::read(&from).unwrap(), b"source");
    }

    #[test]
    fn atomic_write_replaces_content_and_leaves_no_temp() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("f.txt");
        std::fs::write(&target, "old").unwrap();
        atomic_write(&target, b"new").unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "new");
        let leftovers: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains("nerve-tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn read_optional_distinguishes_missing_and_dir() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(read_optional(&tmp.path().join("nope")).unwrap(), None);
        assert!(read_optional(tmp.path()).is_err());
    }
}
