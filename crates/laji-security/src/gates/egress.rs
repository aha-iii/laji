//! 闸门：数据外发（egress）。
//!
//! 拦的是「把本机内容主动送到外部」——读到的凭据、私有源码、客户数据。
//! 判定对象是**动词**而不是主机：普通 `curl https://docs.rs` 不受影响，
//! `curl -F file=@secrets ./x` 才需要确认。
//!
//! 刻意**不**按域名判定、也不拦 `localhost`：本地起 dev server 再自测是主力工作流，
//! 把内网地址当威胁面会制造第一类误伤。

use crate::cmd::segments;
use crate::domain::{Finding, RiskLevel, SecurityRequest};
use crate::gates::Gate;

const GATE: &str = "egress";

pub struct EgressGate {
    enabled: bool,
    outbound_confirm: bool,
}

impl EgressGate {
    pub fn new(enabled: bool, outbound_confirm: bool) -> Self {
        Self {
            enabled,
            outbound_confirm,
        }
    }
}

impl Gate for EgressGate {
    fn id(&self) -> &'static str {
        GATE
    }

    fn priority(&self) -> u8 {
        50
    }

    fn evaluate(&self, req: &SecurityRequest<'_>) -> Option<Finding> {
        if !self.enabled || !self.outbound_confirm {
            return None;
        }
        let command = req.command()?;
        for seg in segments(&command) {
            let joined = seg.text.to_ascii_lowercase();

            // 传输工具：把本地文件送到远端。
            if seg.head_in(&["scp", "rsync", "sftp", "rclone"]) {
                if joined.contains(':') {
                    return Some(finding(seg.text.clone(), "把本地内容传输到远端"));
                }
            }

            // HTTP 客户端：带请求体 / 上传文件 / 非读取动词。
            if seg.head_in(&[
                "curl",
                "wget",
                "invoke-webrequest",
                "invoke-restmethod",
                "iwr",
                "irm",
            ]) || joined.contains("curl ")
            {
                if let Some(reason) = outbound_reason(&seg.argv) {
                    return Some(finding(seg.text.clone(), reason));
                }
            }
        }
        None
    }
}

fn finding(rule: String, detail: &str) -> Finding {
    Finding::confirm(GATE, RiskLevel::High, rule, detail)
}

/// 从 argv 里判断这是不是「往外送数据」的请求。
fn outbound_reason(argv: &[String]) -> Option<&'static str> {
    const BODY_FLAGS: &[&str] = &[
        "-d",
        "--data",
        "--data-raw",
        "--data-binary",
        "--data-urlencode",
        "-f",
        "--form",
        "-t",
        "--upload-file",
        "--json",
        "-infile",
        "-body",
    ];
    const READONLY_VERBS: &[&str] = &["get", "head", "options", "trace"];

    let lower: Vec<String> = argv.iter().map(|a| a.to_ascii_lowercase()).collect();

    for f in BODY_FLAGS {
        if lower.iter().any(|a| a == f) {
            return Some("请求里带上了要发送出去的内容");
        }
    }
    // `-X POST` / `-Method Put`
    for (i, a) in lower.iter().enumerate() {
        if (a == "-x" || a == "--request" || a == "-method") && i + 1 < lower.len() {
            let verb = lower[i + 1].as_str();
            if !READONLY_VERBS.contains(&verb) {
                return Some("这是会改变远端数据的请求而不是读取");
            }
        }
    }
    if lower
        .iter()
        .any(|a| a.starts_with("-f@") || a.starts_with("--form="))
    {
        return Some("请求里带上了要发送出去的内容");
    }
    None
}
