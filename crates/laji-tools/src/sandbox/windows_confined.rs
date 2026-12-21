//! Windows 文件系统沙箱：Low Integrity 令牌 + 工作区降完整性标记。
//!
//! 口径与 Seatbelt 一致：**读宽写严**。工作区树被打上 Low 完整性标记后，用 Low IL
//! 令牌跑的 shell 仍能读写工作区，越界写则被强制完整性策略（no-write-up）拒绝，
//! 报 `ERROR_ACCESS_DENIED`。这样不必改系统目录的 DACL，也不必给工作区授额外的 SID。
//!
//! 三层刻意分开，前三层任何平台都能编译与单测：
//! - [`integrity_args`] / [`environment_block`]：纯参数构造；
//! - [`mark`] / [`release`]：只调 `icacls.exe`，不碰 FFI；
//! - `spawn`：唯一需要 Win32 的部分。
//!
//! 已知取舍：`bInheritHandles=TRUE` 会让子进程额外继承父进程的**读端**句柄（写端仍按
//! 约定关闭，因此 EOF 语义不受影响）。彻底的做法是 `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`，
//! 留作后续收紧；这里先保证边界成立。

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// 工作区完整性档位。沙箱内用 `Low`，回收时还原 `Medium`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Integrity {
    Low,
    Medium,
}

impl Integrity {
    /// `icacls /setintegritylevel` 的档位参数。
    ///
    /// `(OI)(CI)` 是必须的：容器继承让沙箱内新建的子目录与文件自动落同一档位，
    /// 否则新文件回到 Medium，写自己刚建的文件也会被拒。
    pub fn flag(self) -> &'static str {
        match self {
            Self::Low => "(OI)(CI)L",
            Self::Medium => "(OI)(CI)M",
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
        }
    }
}

/// `icacls` 参数：递归整树、遇错继续、安静模式。
///
/// `/C` 不能省：被数据库或杀软占用的文件必然失败，但整棵树的标记不该因此中断，
/// 否则「部分 Low、部分 Medium」会让越界写的判定变得不可预测。
pub fn integrity_args(path: &Path, level: Integrity) -> Vec<OsString> {
    vec![
        path.as_os_str().to_os_string(),
        OsString::from("/setintegritylevel"),
        OsString::from(level.flag()),
        OsString::from("/T"),
        OsString::from("/C"),
        OsString::from("/Q"),
    ]
}

/// 构造传给 `CreateProcessAsUserW` 的环境块（`K=V\0...\0\0`）。
///
/// `lpEnvironment = NULL` 只能继承父进程环境，而 shell 必须带上 `NERVE_AGENT` / `CI` /
/// `TERM` / `NO_COLOR`（工具行为与输出编码都依赖它们）。改 daemon 自身环境是竞态，
/// 因此这里显式合成一份。
///
/// 键按大写排序：Windows 的环境块按不区分大小写的字母序查找。
pub fn environment_block(base: impl IntoIterator<Item = (OsString, OsString)>, extra: &[(&str, &str)]) -> Vec<u16> {
    let mut vars: Vec<(String, OsString)> = Vec::new();
    for (key, value) in base {
        let key = key.to_string_lossy().to_string();
        if ["VITE_DEV_SERVER_URL", "ELECTRON_RENDERER_URL"].iter().any(|k| k.eq_ignore_ascii_case(&key))
            || extra.iter().any(|(k, _)| k.eq_ignore_ascii_case(&key)) {
            continue;
        }
        vars.push((key, value));
    }
    for (key, value) in extra {
        vars.push(((*key).to_string(), OsString::from(value)));
    }
    vars.sort_by(|a, b| a.0.to_ascii_uppercase().cmp(&b.0.to_ascii_uppercase()));

    let mut block: Vec<u16> = Vec::new();
    for (key, value) in vars {
        for unit in OsString::from(format!("{key}=")).encode_wide_units() {
            block.push(unit);
        }
        for unit in value.encode_wide_units() {
            block.push(unit);
        }
        block.push(0);
    }
    block.push(0);
    block
}

/// `OsString` 的 UTF-16 展开：`OsStr::encode_wide` 只在 Windows 上有，因此这里做一层
/// 与平台无关的转换，让环境块逻辑能在 macOS 上单测。
trait WideUnits {
    fn encode_wide_units(&self) -> Vec<u16>;
}

impl WideUnits for OsString {
    #[cfg(windows)]
    fn encode_wide_units(&self) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt as _;
        self.as_os_str().encode_wide().collect()
    }

    #[cfg(not(windows))]
    fn encode_wide_units(&self) -> Vec<u16> {
        // 非 Windows 上按 UTF-8 展开即可：这里只为单测断言键值顺序与终止符。
        use std::os::unix::ffi::OsStrExt as _;
        self.as_os_str().as_bytes().iter().map(|b| *b as u16).collect()
    }
}

/// `icacls.exe` 的绝对路径。
///
/// daemon 常被 IDE / 服务以裁剪过的 `PATH` 拉起，`System32` 不一定在搜索路径里。
pub fn icacls_path() -> PathBuf {
    if let Ok(root) = std::env::var("SystemRoot") {
        let full = PathBuf::from(root).join("System32").join("icacls.exe");
        if full.is_file() {
            return full;
        }
    }
    PathBuf::from("icacls.exe")
}

/// 本机是否具备该方案：Windows 且 `icacls` 存在。
pub fn available() -> bool {
    cfg!(windows) && icacls_path().is_file()
}

fn run_icacls(path: &Path, level: Integrity) -> bool {
    Command::new(icacls_path())
        .args(integrity_args(path, level))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// 把工作区树（含额外可写目录）降为 Low 完整性。
///
/// 任一目录标记失败即返回 `false`：上游据此**不**声明 `fs_write_scoped`，
/// 让策略层继续 fail-closed，而不是在一个半标记的树上假装有边界。
pub fn mark(workspace: &Path, extra_writable: &[PathBuf]) -> bool {
    if !available() {
        return false;
    }
    if !run_icacls(workspace, Integrity::Low) {
        return false;
    }
    extra_writable
        .iter()
        .all(|path| run_icacls(path, Integrity::Low))
}

/// 还原为 Medium 完整性。尽力而为：失败时文件仍可被用户正常读写，
/// 只是又多了一条 Low 标记，不影响正确性。
pub fn release(workspace: &Path, extra_writable: &[PathBuf]) {
    if !available() {
        return;
    }
    run_icacls(workspace, Integrity::Medium);
    for path in extra_writable {
        run_icacls(path, Integrity::Medium);
    }
}

#[cfg(windows)]
pub use win::{spawn, ConfinedChild};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integrity_args_recursive_and_quiet() {
        let args = integrity_args(Path::new(r"C:\repo"), Integrity::Low);
        assert_eq!(args[0], OsString::from(r"C:\repo"));
        assert_eq!(args[1], OsString::from("/setintegritylevel"));
        assert_eq!(args[2], OsString::from("(OI)(CI)L"));
        assert_eq!(args[3], OsString::from("/T"));
        assert_eq!(args[4], OsString::from("/C"));
        assert_eq!(args[5], OsString::from("/Q"));
    }

    #[test]
    fn release_uses_medium_flag() {
        let args = integrity_args(Path::new(r"C:\repo"), Integrity::Medium);
        assert_eq!(args[2], OsString::from("(OI)(CI)M"));
    }

    #[test]
    fn environment_drops_dev_renderer_urls_case_insensitively() {
        let vars = ["Vite_Dev_Server_Url", "ELECTRON_RENDERER_URL"]
            .map(|key| (OsString::from(key), OsString::from("dev-only")));
        let raw = environment_block(vars, &[("CI", "1")]);
        assert_eq!(String::from_utf16_lossy(&raw), "CI=1\0\0");
    }

    #[test]
    fn environment_block_overrides_and_terminates() {
        let base = vec![
            (OsString::from("PATH"), OsString::from("C:\\bin")),
            (OsString::from("CI"), OsString::from("0")),
        ];
        let block = environment_block(base, &[("CI", "1")]);
        // 结尾必须是双 NUL。
        assert_eq!(&block[block.len() - 2..], &[0, 0]);
        // 覆盖而非追加：只应出现一个 CI=。
        let text: String = block.iter().map(|u| *u as u8 as char).collect();
        assert_eq!(text.matches("CI=").count(), 1, "{text:?}");
        assert!(text.contains("CI=1"), "{text:?}");
        assert!(text.contains("PATH=C:\\bin"), "{text:?}");
    }

    #[test]
    fn environment_block_is_case_insensitive_sorted() {
        let base = vec![
            (OsString::from("zeta"), OsString::from("1")),
            (OsString::from("Alpha"), OsString::from("2")),
        ];
        let block = environment_block(base, &[]);
        let text: String = block.iter().map(|u| *u as u8 as char).collect();
        let alpha = text.find("Alpha=").unwrap();
        let zeta = text.find("zeta=").unwrap();
        assert!(alpha < zeta, "{text:?}");
    }

    #[test]
    fn available_is_false_off_windows() {
        #[cfg(not(windows))]
        assert!(!available());
    }
}

/// 唯一需要 Win32 的部分：用 Low Integrity 令牌起子进程。
#[cfg(windows)]
mod win {
    use std::ffi::OsStr;
    use std::io;
    use std::mem::{size_of, zeroed};
    use std::os::windows::ffi::OsStrExt as _;
    use std::os::windows::io::{FromRawHandle, RawHandle};
    use std::os::windows::process::ExitStatusExt as _;
    use std::path::Path;
    use std::process::ExitStatus;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
    use windows_sys::Win32::Security::{
        CreateRestrictedToken, CreateWellKnownSid, GetLengthSid, SetTokenInformation,
        TokenIntegrityLevel, WinLowLabelSid, DISABLE_MAX_PRIVILEGE, SECURITY_ATTRIBUTES,
        TOKEN_ADJUST_DEFAULT, TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_MANDATORY_LABEL,
        TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Pipes::CreatePipe;
    use windows_sys::Win32::System::SystemServices::SE_GROUP_INTEGRITY;
    use windows_sys::Win32::System::Threading::{
        CreateProcessAsUserW, CreateProcessWithTokenW, GetCurrentProcess, GetExitCodeProcess,
        OpenProcessToken, TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW, INFINITE,
        LOGON_WITH_PROFILE, PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW,
    };

    /// `ERROR_PRIVILEGE_NOT_HELD`：CreateProcessAsUser 缺 SeAssignPrimaryTokenPrivilege 时的错码。
    const ERROR_PRIVILEGE_NOT_HELD: i32 = 1314;

    struct Owned(HANDLE);

    impl Owned {
        fn new(handle: HANDLE) -> Self {
            Self(handle)
        }

        fn raw(&self) -> HANDLE {
            self.0
        }
    }

    impl Drop for Owned {
        fn drop(&mut self) {
            // SAFETY: 句柄由对应 Win32 调用创建，只此一份所有权。
            unsafe { CloseHandle(self.0) };
        }
    }

    fn wide(value: &OsStr) -> Vec<u16> {
        value.encode_wide().chain(std::iter::once(0)).collect()
    }

    /// 当前进程主令牌的受限副本，并把完整性级别降到 Low。
    ///
    /// `DISABLE_MAX_PRIVILEGE` 让结果成为「调用者主令牌的受限版本」：
    /// `CreateProcessAsUser` 对这种令牌不要求 `SeAssignPrimaryTokenPrivilege`，
    /// 普通用户进程就能拉起。
    fn low_integrity_token() -> io::Result<Owned> {
        // SAFETY: 所有出参都指向本地已初始化变量；每个返回值在使用前检查。
        unsafe {
            let mut base: HANDLE = 0;
            let opened = OpenProcessToken(
                GetCurrentProcess(),
                TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT,
                &mut base,
            );
            if opened == 0 {
                return Err(io::Error::last_os_error());
            }
            let base = Owned::new(base);

            let mut restricted: HANDLE = 0;
            let created = CreateRestrictedToken(
                base.raw(),
                DISABLE_MAX_PRIVILEGE,
                0,
                std::ptr::null(),
                0,
                std::ptr::null(),
                0,
                std::ptr::null(),
                &mut restricted,
            );
            if created == 0 {
                return Err(io::Error::last_os_error());
            }
            let restricted = Owned::new(restricted);

            // 先取 Low 标签的 SID，再与 TOKEN_MANDATORY_LABEL 拼进同一块连续内存：
            // SetTokenInformation 只按 cbSize 拷一段字节，SID 必须在同一块里。
            let mut sid = [0u8; 68];
            let mut sid_len = sid.len() as u32;
            let built = CreateWellKnownSid(
                WinLowLabelSid,
                std::ptr::null_mut(),
                sid.as_mut_ptr().cast(),
                &mut sid_len,
            );
            if built == 0 {
                return Err(io::Error::last_os_error());
            }
            let sid_len = GetLengthSid(sid.as_mut_ptr().cast()) as usize;
            let total = size_of::<TOKEN_MANDATORY_LABEL>() + sid_len;
            let mut buf = vec![0u8; total];
            let label = buf.as_mut_ptr().cast::<TOKEN_MANDATORY_LABEL>();
            let sid_slot = buf.as_mut_ptr().add(size_of::<TOKEN_MANDATORY_LABEL>());
            (*label).Label.Attributes = SE_GROUP_INTEGRITY as u32;
            (*label).Label.Sid = sid_slot.cast();
            std::ptr::copy_nonoverlapping(sid.as_ptr(), sid_slot, sid_len);
            if SetTokenInformation(
                restricted.raw(),
                TokenIntegrityLevel,
                buf.as_mut_ptr().cast(),
                total as u32,
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(restricted)
        }
    }

    /// 一对匿名管道：句柄可继承，子进程只拿约定的一端。
    fn pipe() -> io::Result<(Owned, Owned)> {
        // SAFETY: 出参指向本地变量；sa 为完整初始化的栈结构。
        unsafe {
            let mut sa: SECURITY_ATTRIBUTES = zeroed();
            sa.nLength = size_of::<SECURITY_ATTRIBUTES>() as u32;
            sa.bInheritHandle = 1;
            let mut read: HANDLE = 0;
            let mut write: HANDLE = 0;
            if CreatePipe(&mut read, &mut write, &sa, 0) == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok((Owned::new(read), Owned::new(write)))
        }
    }

    pub struct ConfinedChild {
        process: isize,
        reaped: bool,
        pub stdout: Option<std::fs::File>,
        pub stderr: Option<std::fs::File>,
    }

    impl ConfinedChild {
        pub fn raw_handle(&self) -> RawHandle {
            self.process as RawHandle
        }

        pub async fn wait(&mut self) -> io::Result<ExitStatus> {
            if self.reaped {
                return Ok(ExitStatus::from_raw(0));
            }
            let process = self.process;
            let code = tokio::task::spawn_blocking(move || {
                // SAFETY: `process` 是本结构独占的进程句柄，生命周期覆盖本调用。
                unsafe {
                    if WaitForSingleObject(process as HANDLE, INFINITE) != WAIT_OBJECT_0 {
                        return Err(io::Error::last_os_error());
                    }
                    let mut code: u32 = 0;
                    if GetExitCodeProcess(process as HANDLE, &mut code) == 0 {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(code)
                }
            })
            .await
            .map_err(|e| io::Error::other(e.to_string()))??;
            self.reaped = true;
            Ok(ExitStatus::from_raw(code))
        }

        pub async fn kill(&mut self) -> io::Result<()> {
            // SAFETY: 句柄有效且独占；TerminateProcess 对已退出进程是无害的。
            unsafe {
                if TerminateProcess(self.process as HANDLE, 1) == 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            Ok(())
        }
    }

    impl Drop for ConfinedChild {
        fn drop(&mut self) {
            // 等价于 `kill_on_drop(true)`：没被 wait 过就终止，别留孤儿占着 cwd。
            // SAFETY: 句柄独占，close 前先终止是刻意行为。
            unsafe {
                if !self.reaped {
                    TerminateProcess(self.process as HANDLE, 1);
                }
                CloseHandle(self.process as HANDLE);
            }
        }
    }

    /// 用 Low Integrity 令牌拉起子进程。
    ///
    /// stdio 走匿名管道：stdin 只给读端（父进在 spawn 后关闭写端，子进程读即 EOF，
    /// 与 `Stdio::null()` 等效）；stdout / stderr 父进保留读端、关闭写端，
    /// 否则读端永远等不到 EOF。
    pub fn spawn(
        program: &Path,
        args: &str,
        cwd: &Path,
        env_extra: &[(&str, &str)],
    ) -> io::Result<ConfinedChild> {
        let token = low_integrity_token()?;
        let (stdin_r, stdin_w) = pipe()?;
        let (stdout_r, stdout_w) = pipe()?;
        let (stderr_r, stderr_w) = pipe()?;

        let app = wide(program.as_os_str());
        let mut cmdline = wide(OsStr::new(args));
        let mut cwd_wide = wide(cwd.as_os_str());
        let mut env = super::environment_block(std::env::vars_os(), env_extra);

        // SAFETY: 句柄均来自上面的成功调用；宽字符缓冲在整个调用期间存活。
        unsafe {
            let mut si: STARTUPINFOW = zeroed();
            si.cb = size_of::<STARTUPINFOW>() as u32;
            si.dwFlags = STARTF_USESTDHANDLES;
            si.hStdInput = stdin_r.raw();
            si.hStdOutput = stdout_w.raw();
            si.hStdError = stderr_w.raw();

            let mut pi: PROCESS_INFORMATION = zeroed();
            let mut started = CreateProcessAsUserW(
                token.raw(),
                app.as_ptr(),
                cmdline.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
                CREATE_NO_WINDOW,
                env.as_mut_ptr().cast(),
                cwd_wide.as_mut_ptr(),
                &si,
                &mut pi,
            );
            if started == 0 && io::Error::last_os_error().raw_os_error() == Some(ERROR_PRIVILEGE_NOT_HELD)
            {
                // 宿主机策略不给 SeAssignPrimaryTokenPrivilege 时的退路：
                // CreateProcessWithTokenW 只要求 SeImpersonatePrivilege（普通用户持有）。
                started = CreateProcessWithTokenW(
                    token.raw(),
                    LOGON_WITH_PROFILE,
                    app.as_ptr(),
                    cmdline.as_mut_ptr(),
                    CREATE_NO_WINDOW,
                    env.as_mut_ptr().cast(),
                    cwd_wide.as_mut_ptr(),
                    &si,
                    &mut pi,
                );
            }
            if started == 0 {
                return Err(io::Error::last_os_error());
            }
            let process = Owned::new(pi.hProcess);
            // 主线程句柄这里用不到（不 ResumeThread：未传 CREATE_SUSPENDED）。
            CloseHandle(pi.hThread);
            // 父进必须放开写端，否则管道永不 EOF。
            drop(stdin_w);
            drop(stdout_w);
            drop(stderr_w);

            Ok(ConfinedChild {
                process: {
                    let raw = process.raw();
                    std::mem::forget(process);
                    raw as isize
                },
                reaped: false,
                stdout: Some(std::fs::File::from_raw_handle(stdout_r.raw() as RawHandle)),
                stderr: Some(std::fs::File::from_raw_handle(stderr_r.raw() as RawHandle)),
            })
        }
    }
}
