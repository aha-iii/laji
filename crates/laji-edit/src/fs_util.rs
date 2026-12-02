//! 文件系统原语：单文件原子写入。

use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

static TMP_NONCE: AtomicU64 = AtomicU64::new(0);

/// 写临时文件后 `rename` 覆盖目标：崩溃 / 中途失败时目标要么是旧内容要么是新内容，
/// 不会出现半截文件。目标已存在时沿用其权限位（unix）。父目录须已存在。
pub(crate) fn atomic_write(target: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = target.parent().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "target has no parent directory",
        )
    })?;
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let nonce = TMP_NONCE.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(".{name}.nerve-tmp-{}-{nonce}", std::process::id()));

    let result = (|| {
        std::fs::write(&tmp, bytes)?;
        #[cfg(unix)]
        if let Ok(meta) = std::fs::metadata(target) {
            std::fs::set_permissions(&tmp, meta.permissions())?;
        }
        std::fs::rename(&tmp, target)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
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
