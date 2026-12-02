//! 命令里**不落到文件系统**的目标：空设备（`$null` / `NUL` / `/dev/null`）。
//!
//! 为什么单独一层：[`crate::cmd`] 的重定向抽取只认「`>` / `>>` 后面那个词元」这种
//! 词法形态，分不出「会落盘的路径」和「空设备」。空设备是一个**闭集合**，枚举得出
//! 来，因此不该让 `> $null` 掉进 `undetermined_write_target` 的 fail-closed 分支
//! （「命令在写入，但目标判不出」），也不该让 `> /dev/null` 被
//! [`laji_core::path_escapes_workspace`] 判成「触及工作区外路径」。
//!
//! 边界（刻意保守）：
//! - 只认**整词**：`nul.txt`、`./dev/null`、`D:\nul` 都是普通路径，不在此列；
//! - 只收**确定不落地**的空设备。`$env:TEMP\x`、`$DEST/payload` 这类变量的取值域
//!   是开放的，判不出就是判不出，仍交给 fail-closed——本模块不是「猜路径」；
//! - **不**放进 [`laji_core::path_escapes_workspace`]：那是**纯路径**判据，
//!   `/dev/null` 作为路径确实在工作区之外。「不落地」是 shell 语义，属于本层，
//!   由调用方在抽取目标时剔除。
//!
//! 已知代价（每条例外都要写清代价，不然下一个人只会再加一条）：
//!
//! | 令牌 | 代价 |
//! |------|------|
//! | `/dev/null` | Windows 上若真落盘会写成 `<盘符>:\dev\null`（工作区外），这里仍按空设备处理：它是跨平台脚本的惯用空设备，且这类写入几乎必然因目录不存在而失败 |
//! | `nul` / `nul:` | Unix 上 `nul` 是合法文件名，`rm nul` 因此不再计入删除预算 |
//!
//! 要按平台或按命令族收紧，改这一处即可——这正是把它拎出来的原因。

/// 令牌是否是**不落地**的空设备。
///
/// 大小写不敏感（PowerShell 变量与 Windows 设备名皆然），并剥掉一层引号：
/// [`crate::cmd::write_targets`] 的 `[IO.File]::WriteAllText('…')` 分支会留下引号。
pub fn is_non_file_target(token: &str) -> bool {
    /// 闭集合：`$null` = PowerShell；`nul` / `nul:` = cmd.exe；`/dev/null` = POSIX。
    const DEVICES: [&str; 4] = ["$null", "nul", "nul:", "/dev/null"];
    let t = token.trim().trim_matches(['\'', '"']);
    DEVICES.iter().any(|d| t.eq_ignore_ascii_case(d))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_the_closed_set() {
        for t in [
            "$null",
            "$NULL",
            "NUL",
            "nul:",
            "/dev/null",
            "/DEV/NULL",
            "\"$null\"",
        ] {
            assert!(is_non_file_target(t), "{t} 应判为空设备");
        }
    }

    #[test]
    fn plain_paths_are_not_devices() {
        for t in [
            "nul.txt",
            "./dev/null",
            "D:\\nul",
            ".laji/scratch/x.txt",
            "$env:TEMP\\x",
            "$DEST/payload",
            "",
        ] {
            assert!(!is_non_file_target(t), "{t} 不该被当成空设备");
        }
    }
}
