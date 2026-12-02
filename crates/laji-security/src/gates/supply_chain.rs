//! 闸门：供应链与持久化。
//!
//! 共同点是「**一次授权换永久执行**」——当下看不出的行为会在以后自己跑起来，
//! 比删几个文件更难撤销。
//!
//! 与硬拒的分工：`curl … | sh` 这类管道直执已在 [`super::hard_deny`] 里硬拒，
//! 本闸门处理的是**非管道**形态（下载后单独执行、装包脚本、钩子、定时任务、自启）。
//!
//! 每一项都是「逐次确认」而非拒绝——因为装依赖、跑构建本来就是正常开发动作。

use crate::cmd::{is_switch, segments, Segment};
use crate::config::SupplyChainPolicy;
use crate::domain::{Finding, RiskLevel, SecurityRequest};
use crate::gates::Gate;

const GATE: &str = "supply_chain";

pub struct SupplyChainGate {
    enabled: bool,
    policy: SupplyChainPolicy,
}

impl SupplyChainGate {
    pub fn new(enabled: bool, policy: SupplyChainPolicy) -> Self {
        Self { enabled, policy }
    }
}

impl Gate for SupplyChainGate {
    fn id(&self) -> &'static str {
        GATE
    }

    fn priority(&self) -> u8 {
        30
    }

    fn evaluate(&self, req: &SecurityRequest<'_>) -> Option<Finding> {
        if !self.enabled || !self.policy.any_enabled() {
            return None;
        }
        let command = req.command()?;
        let segs = segments(&command);

        if self.policy.net_script {
            if let Some(rule) = net_script_hit(&segs) {
                return Some(confirm(rule, "下载的脚本在本地执行，来源不受控"));
            }
        }
        if self.policy.pkg_script {
            if let Some(rule) = pkg_script_hit(&segs, req.workspace_root) {
                return Some(confirm(rule, "装依赖或构建时会顺带执行其中的脚本"));
            }
        }
        if self.policy.git_hook {
            if let Some(rule) = git_hook_hit(&segs) {
                return Some(confirm(rule, "安装的钩子会在你下次提交时自动执行"));
            }
        }
        if self.policy.cron_task {
            if let Some(rule) = cron_hit(&segs) {
                return Some(confirm(rule, "注册的定时任务会在后台自动运行"));
            }
        }
        if self.policy.auto_start {
            if let Some(rule) = autostart_hit(&segs) {
                return Some(confirm(rule, "写入的启动项会在开机或登录时自动运行"));
            }
        }
        None
    }
}

fn confirm(rule: String, detail: &str) -> Finding {
    Finding::confirm(GATE, RiskLevel::High, rule, detail)
}

fn sub(seg: &Segment) -> Option<String> {
    seg.argv
        .iter()
        .skip(1)
        .find(|a| !a.starts_with('-'))
        .map(|a| a.to_ascii_lowercase())
}

/// 「只询问」形态：命令头之后**全是开关**，且至少有一个明确的只读探针标记。
///
/// `cargo --version` / `npm -v` / `dotnet --list-sdks` 不是安装动作，但 [`sub`] 会把
/// 这些开关全部过滤掉并返回 `None`，再被 `pkg_script_hit` 当成「无子命令 = 按安装
/// 处理」——于是任何一次工具链版本查询都会弹一张高风险卡。
///
/// 反向也守住：`yarn --silent`（只有修饰性开关、没有探针标记）仍按安装处理——
/// yarn v1 的裸调用确实会装依赖，不能被两个开关洗白。
fn probe_only(seg: &Segment) -> bool {
    /// 探针标记闭集合：版本、帮助，以及 `--list-*` / `--info` 这类纯查询。
    const PROBES: [&str; 6] = ["--version", "-version", "-v", "--help", "-h", "-?"];
    let args: Vec<String> = seg
        .argv
        .iter()
        .skip(1)
        .map(|a| a.to_ascii_lowercase())
        .collect();
    // 有非开关参数说明在指定对象 / 子命令，不是「问一句就走」。
    if args.is_empty() || !args.iter().all(|a| is_switch(a)) {
        return false;
    }
    args.iter()
        .any(|a| PROBES.contains(&a.as_str()) || a == "--info" || a.starts_with("--list"))
}

/// 联网下载后**单独**执行脚本（管道形态已由硬拒覆盖）。
fn net_script_hit(segs: &[Segment]) -> Option<String> {
    const DOWNLOADERS: &[&str] = &[
        "curl",
        "wget",
        "iwr",
        "invoke-webrequest",
        "invoke-restmethod",
    ];
    const RUNNERS: &[&str] = &[
        "sh",
        "bash",
        "zsh",
        "pwsh",
        "powershell",
        "python",
        "python3",
        "node",
        "source",
    ];

    let has_download = segs
        .iter()
        .find(|s| s.head_in(DOWNLOADERS))
        .map(|s| s.head.clone())?;
    let runner = segs
        .iter()
        .find(|s| s.head_in(RUNNERS) || s.text.starts_with("./"))
        .map(|s| s.head.clone())?;
    Some(format!("{has_download} 下载后由 {runner} 执行"))
}

/// 装包脚本 / 构建脚本。
fn pkg_script_hit(segs: &[Segment], workspace_root: &str) -> Option<String> {
    const PKG: &[(&str, &[&str])] = &[
        ("npm", &["install", "i", "ci", "add"]),
        ("pnpm", &["install", "i", "ci", "add"]),
        ("yarn", &["install", "add", "up"]),
        ("bun", &["install", "add"]),
        ("pip", &["install"]),
        ("pip3", &["install"]),
        ("poetry", &["install", "add"]),
        ("bundle", &["install"]),
        ("gem", &["install"]),
        ("composer", &["install", "require"]),
        ("go", &["get"]),
        ("dotnet", &["add", "restore"]),
        ("cargo", &["install"]),
    ];
    for seg in segs {
        let head = seg.head.to_ascii_lowercase();
        let head = head.strip_suffix(".exe").unwrap_or(&head).to_string();
        for (name, subs) in PKG {
            if head != *name {
                continue;
            }
            let ok = match sub(seg) {
                // 无子命令（`yarn` / `npm i`）按安装处理；但「只有开关」的版本 /
                // 帮助查询不是安装动作，见 [`probe_only`]。
                None => !probe_only(seg),
                Some(s) => subs.contains(&s.as_str()),
            };
            if ok {
                return Some(seg.text.clone());
            }
        }
        // `cargo build` 只在工作区真的存在 `build.rs` 时才提示——否则每天弹几十次。
        if head == "cargo" {
            if let Some(s) = sub(seg) {
                if matches!(s.as_str(), "build" | "check" | "test" | "run" | "bench") {
                    let has_build_rs = !workspace_root.trim().is_empty()
                        && std::path::Path::new(workspace_root)
                            .join("build.rs")
                            .is_file();
                    if has_build_rs {
                        return Some(format!("{}（会执行 build.rs）", seg.text));
                    }
                }
            }
        }
    }
    None
}

/// 安装 git 钩子（含把 hooks 目录指到别处，这是常见的绕过手法）。
fn git_hook_hit(segs: &[Segment]) -> Option<String> {
    for seg in segs {
        if seg.head_in(&["husky", "lefthook", "pre-commit", "simple-git-hooks"]) {
            if sub(seg).is_some_and(|s| s == "install") {
                return Some(seg.text.clone());
            }
        }
        if seg.head_in(&["git"]) && seg.text.to_ascii_lowercase().contains("hookspath") {
            return Some(seg.text.clone());
        }
    }
    None
}

/// 定时任务类的**只读**形态：查询、列出、打印。
///
/// 写形态优先于只读形态——`crontab -l -r` 带了个 `-l`，但它真会删掉整个 crontab，
/// 不能让只读标记给它洗白。
///
/// 与 `hard_deny::persistence` 对 `crontab -l` 的放行口径一致——看一眼有没有这个任务
/// 不改变任何持久化状态，逐次确认只会把确认弹窗驯化成无脑点「同意」。
fn cron_read_only(seg: &Segment) -> bool {
    let tail: Vec<String> = seg
        .argv
        .iter()
        .skip(1)
        .map(|a| a.to_ascii_lowercase())
        .collect();
    // 写标记优先：只读标记不能给混写洗白。
    if cron_write_marker(seg, &tail) {
        return false;
    }
    if seg.head_in(&["crontab"]) {
        return tail.iter().any(|a| a == "-l" || a == "--list");
    }
    if seg.head_in(&["schtasks"]) {
        // Windows 的子命令用 `/` 前缀，不经过 [`sub`] 的 `-` 过滤。
        return tail.iter().any(|a| a == "/query");
    }
    if seg.head_in(&["launchctl"]) {
        let s = tail.iter().find(|a| !a.starts_with('-'));
        return matches!(s.map(String::as_str), Some("list" | "print" | "getenv"));
    }
    if seg.head_in(&["at"]) {
        return tail.iter().any(|a| a == "-l" || a == "-c");
    }
    // `atd` 是常驻守护进程本身，没有只读的查询形态。
    false
}

/// 该段里是否有**写入持久化**的标记；任一项命中即视为写形态。
fn cron_write_marker(seg: &Segment, tail: &[String]) -> bool {
    const WRITE_VERBS: &[&str] = &["load", "bootstrap", "enable", "kickstart", "submit"];
    if seg.head_in(&["crontab"]) {
        // `-r` 删除、`-e` 编辑、`-i` 交互编辑；非 `-` 开头的参数是「用文件替换 crontab」。
        return tail
            .iter()
            .any(|a| matches!(a.as_str(), "-r" | "-e" | "-i") || !a.starts_with('-'));
    }
    if seg.head_in(&["schtasks"]) {
        return tail
            .iter()
            .any(|a| matches!(a.as_str(), "/create" | "/change" | "/delete"));
    }
    if seg.head_in(&["launchctl"]) {
        return tail.iter().any(|a| WRITE_VERBS.contains(&a.as_str()));
    }
    if seg.head_in(&["at"]) {
        // `-f` 从文件取命令、`-r`/`-d` 删队列项、`-m` 额外发信。
        return tail
            .iter()
            .any(|a| matches!(a.as_str(), "-f" | "-r" | "-d" | "-m"));
    }
    false
}

fn cron_hit(segs: &[Segment]) -> Option<String> {
    for seg in segs {
        if seg.head_in(&["crontab", "schtasks", "launchctl", "at", "atd"]) && !cron_read_only(seg) {
            return Some(seg.text.clone());
        }
        if seg.head_in(&["systemctl"]) {
            let s = sub(seg).unwrap_or_default();
            if matches!(s.as_str(), "enable" | "start" | "restart" | "daemon-reload") {
                return Some(seg.text.clone());
            }
        }
    }
    None
}

fn autostart_hit(segs: &[Segment]) -> Option<String> {
    for seg in segs {
        let joined = seg.text.to_ascii_lowercase();
        if seg.head_in(&["sc"]) && sub(seg).is_some_and(|s| s == "create") {
            return Some(seg.text.clone());
        }
        if seg.head_in(&["update-rc.d", "chkconfig", "systemd"]) {
            return Some(seg.text.clone());
        }
        // `reg add HKCU\...\Run` / `\RunOnce` 启动项
        if seg.head_in(&["reg"]) && (joined.contains("runonce") || joined.contains("\\run ")) {
            return Some(seg.text.clone());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cmd::segments;

    fn hit(command: &str) -> Option<String> {
        cron_hit(&segments(command))
    }

    #[test]
    fn read_only_cron_queries_pass() {
        for cmd in [
            "schtasks /query /tn LajiPackCombined /fo LIST",
            "schtasks /Query /FO CSV",
            "crontab -l",
            "crontab --list",
            "launchctl list",
            "launchctl print system/com.apple.thing",
            "at -l",
        ] {
            assert!(hit(cmd).is_none(), "{cmd} 只是查询，不该弹确认");
        }
    }

    #[test]
    fn cron_writes_still_confirm() {
        for cmd in [
            "schtasks /create /tn LajiPackCombined /tr pack.cmd /sc onlogon",
            "schtasks /change /tn X /tr y.exe",
            "schtasks /delete /tn X /f",
            "crontab -r",
            "crontab -e",
            "crontab /tmp/cron.txt",
            "launchctl load ~/Library/LaunchAgents/a.plist",
            "launchctl bootstrap gui/501 a.plist",
            "at 10:00 tomorrow",
            "atd",
        ] {
            assert!(hit(cmd).is_some(), "{cmd} 会写持久化条目，必须确认");
        }
    }

    #[test]
    fn read_marker_cannot_whiten_a_write() {
        // 同一段里同时带只读和写标记时，按写处理。
        for cmd in [
            "crontab -l -r",
            "crontab -l /tmp/cron.txt",
            "schtasks /query /create /tn X /tr calc.exe",
            "launchctl list bootstrap gui/501 a.plist",
            "at -l -r 1",
        ] {
            assert!(hit(cmd).is_some(), "{cmd} 里含写操作，不能只按查询放行");
        }
    }

    #[test]
    fn query_does_not_exempt_the_rest_of_the_command() {
        let cmd = "schtasks /query /tn X /fo LIST ; schtasks /create /tn X /tr calc.exe";
        assert!(hit(cmd).is_some(), "前一段是查询，不能顺带放行后面的注册");
    }

    fn pkg(command: &str) -> Option<String> {
        pkg_script_hit(&segments(command), "/w")
    }

    #[test]
    fn toolchain_version_probes_are_not_installs() {
        // 回归：`sub()` 把 `--version` 当开关过滤掉并返回 `None`，再被当成
        // 「无子命令 = 按安装处理」，于是任何一次版本查询都弹高风险卡。
        for cmd in [
            "cargo --version",
            "cargo --version; rustc --version",
            "rustc --version",
            "npm -v",
            "pnpm --version",
            "yarn --help",
            "pip --version",
            "dotnet --list-sdks",
            "go version",
        ] {
            assert!(pkg(cmd).is_none(), "{cmd} 只是问一句，不该弹供应链确认");
        }
    }

    #[test]
    fn installs_still_confirm() {
        for cmd in [
            "npm install",
            "npm i left-pad",
            "pnpm install --frozen-lockfile",
            "yarn",
            // 只有修饰性开关、没有探针标记：yarn 裸调用确实会装依赖。
            "yarn --silent",
            "pip install requests",
            "pip install --upgrade pip --version",
            "cargo install cargo-watch",
            "dotnet restore",
            "bundle install",
            "go get github.com/x/y",
        ] {
            assert!(pkg(cmd).is_some(), "{cmd} 会执行装包脚本，必须确认");
        }
    }
}
