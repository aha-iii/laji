//! 闸门：出厂硬拒。
//!
//! 最高优先级——它拦的是「不可逆且必然越界」的动作，任何配置都不能解除。

use crate::domain::{Finding, RiskLevel, SecurityRequest};
use crate::gates::Gate;

pub struct HardDenyGate {
    enabled: bool,
}

impl HardDenyGate {
    pub fn new(enabled: bool) -> Self {
        Self { enabled }
    }
}

const GATE: &str = "hard_deny";

impl Gate for HardDenyGate {
    fn id(&self) -> &'static str {
        GATE
    }

    fn priority(&self) -> u8 {
        5
    }

    fn evaluate(&self, req: &SecurityRequest<'_>) -> Option<Finding> {
        if !self.enabled {
            return None;
        }
        let command = req.command()?;
        let hit = crate::hard_deny::check(&command)?;
        Some(Finding::deny(
            GATE,
            RiskLevel::Critical,
            hit.rule.clone(),
            format!(
                "{}（{}）属于出厂硬拒，无法通过规则或审批档位放行",
                hit.rule,
                category_label(hit.category)
            ),
        ))
    }
}

fn category_label(c: crate::hard_deny::HardDenyCategory) -> &'static str {
    use crate::hard_deny::HardDenyCategory as C;
    match c {
        C::DestructiveFs => "破坏性文件操作",
        C::Disk => "磁盘级操作",
        C::Privilege => "提权",
        C::Availability => "关机或重启",
        C::GitHistory => "git 历史破坏",
        C::RemoteScript => "远程脚本直接执行",
        C::Persistence => "注册常驻服务或定时任务",
        C::Other => "其他高危模式",
    }
}
