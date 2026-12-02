//! [`HookRunner`]：按事件顺序调用已注册 Hook；`pre_tool_use` 遇 Deny 即短路。
//!
//! **执行前**会先过 [`HookGuard`]：命令型 Hook 在 `spawn` 之前必须拿到许可，
//! 否则 `.laji/hooks.toml` 就是一条不受门控约束的任意命令执行通道。

use std::sync::Arc;

use laji_core::{AgentResult, HookContext, HookEvent, HookOutcome, RunHook};
use tracing::warn;

use super::guard::HookGuard;

/// 已加载的 Run 生命周期 Hook 集合（daemon 启动时从插件 registry 填充）。
#[derive(Default, Clone)]
pub struct HookRunner {
    hooks: Vec<Arc<dyn RunHook>>,
    /// 命令型 Hook 的执行闸门；`None` = 不设防（仅测试与安全域整体关闭时）。
    guard: Option<Arc<dyn HookGuard>>,
}

impl HookRunner {
    pub fn new(hooks: Vec<Arc<dyn RunHook>>) -> Self {
        Self { hooks, guard: None }
    }

    pub fn register(&mut self, hook: Arc<dyn RunHook>) {
        self.hooks.push(hook);
    }

    /// 装配执行闸门；`runner_for_workspace` 克隆时会一并带过去。
    pub fn with_guard(mut self, guard: Arc<dyn HookGuard>) -> Self {
        self.guard = Some(guard);
        self
    }

    pub fn is_empty(&self) -> bool {
        self.hooks.is_empty()
    }

    /// 依次调用订阅了 `ctx.event` 的 Hook；`Deny` / `ModifyToolArgs` 由调用方解释。
    ///
    /// 被闸门拒绝的 Hook **跳过执行**（而不是把整条 Run Deny 掉）：语义是
    /// 「这条 Hook 不被允许运行」，等价于它不存在；拒绝原因已由安全审计记录。
    pub async fn run(&self, ctx: &HookContext) -> AgentResult<HookOutcome> {
        let mut merged = HookOutcome::Continue;
        for hook in self
            .hooks
            .iter()
            .filter(|h| h.events().contains(&ctx.event))
        {
            if let Some((program, args)) = hook.command_line() {
                if let Some(guard) = &self.guard {
                    let line = compose(&program, &args);
                    if let Err(reason) = guard.allow_command(
                        &ctx.run_id,
                        &ctx.workspace_root,
                        hook.plugin_id(),
                        &line,
                    ) {
                        warn!(
                            plugin = hook.plugin_id(),
                            event = ctx.event.as_str(),
                            %line,
                            %reason,
                            "hook skipped: blocked by security gate"
                        );
                        continue;
                    }
                }
            }
            match hook.invoke(ctx).await {
                Ok(out) => {
                    merged = merge_outcomes(merged, out);
                    if matches!(merged, HookOutcome::Deny { .. }) {
                        return Ok(merged);
                    }
                }
                Err(e) => {
                    warn!(
                        plugin = hook.plugin_id(),
                        event = ctx.event.as_str(),
                        error = %e,
                        "hook failed; fail-open as Continue"
                    );
                }
            }
        }
        Ok(merged)
    }
}

/// 把 `(程序, 参数)` 还原成一行命令文本，供闸门做词法分析；
/// 含空白的参数加双引号，保持与真实 shell 一致的分词结果。
fn compose(program: &str, args: &[String]) -> String {
    let mut out = program.to_string();
    for a in args {
        out.push(' ');
        if a.contains(' ') {
            out.push('"');
            out.push_str(a);
            out.push('"');
        } else {
            out.push_str(a);
        }
    }
    out
}

fn merge_outcomes(current: HookOutcome, next: HookOutcome) -> HookOutcome {
    match (&current, &next) {
        (_, HookOutcome::Deny { .. }) => next,
        (HookOutcome::ModifyToolArgs { .. }, _) => current,
        (_, HookOutcome::ModifyToolArgs { .. }) => next,
        _ => current,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hooks::guard::AllowAllHookGuard;
    use async_trait::async_trait;
    use laji_core::{HookContext, RunPhase};

    struct FixedCommandHook {
        id: String,
        program: String,
        args: Vec<String>,
        executed: Arc<std::sync::atomic::AtomicUsize>,
    }

    #[async_trait]
    impl RunHook for FixedCommandHook {
        fn plugin_id(&self) -> &str {
            &self.id
        }
        fn events(&self) -> &[HookEvent] {
            &[HookEvent::RunStart]
        }
        fn command_line(&self) -> Option<(String, Vec<String>)> {
            Some((self.program.clone(), self.args.clone()))
        }
        async fn invoke(&self, _ctx: &HookContext) -> AgentResult<HookOutcome> {
            self.executed
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(HookOutcome::Continue)
        }
    }

    struct DenyGuard;

    impl HookGuard for DenyGuard {
        fn allow_command(&self, _: &str, _: &str, _: &str, line: &str) -> Result<(), String> {
            Err(format!("blocked: {line}"))
        }
    }

    fn ctx() -> HookContext {
        HookContext {
            event: HookEvent::RunStart,
            phase: RunPhase::Initializing,
            run_id: "r".into(),
            workspace_root: "/w".into(),
            turn: 1,
            tool_name: None,
            call_id: None,
            arguments_json: None,
            tool_ok: None,
            tool_output: None,
            child_run_id: None,
            subagent_kind: None,
            spawn_mode: None,
            isolation: None,
            subagent_task: None,
            assistant_text: None,
        }
    }

    fn runner(
        guard: Option<Arc<dyn HookGuard>>,
        executed: Arc<std::sync::atomic::AtomicUsize>,
    ) -> HookRunner {
        let mut r = HookRunner::new(vec![Arc::new(FixedCommandHook {
            id: "p1".into(),
            program: "echo".into(),
            args: vec!["hello world".into()],
            executed,
        })]);
        if let Some(g) = guard {
            r = r.with_guard(g);
        }
        r
    }

    #[tokio::test]
    async fn hook_runs_when_no_guard() {
        let n = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        runner(None, n.clone()).run(&ctx()).await.unwrap();
        assert_eq!(n.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn blocked_hook_is_skipped_not_run() {
        let n = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let out = runner(Some(Arc::new(DenyGuard)), n.clone())
            .run(&ctx())
            .await
            .unwrap();
        assert_eq!(out, HookOutcome::Continue);
        assert_eq!(
            n.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "被闸门拒绝的 Hook 不得执行"
        );
    }

    #[tokio::test]
    async fn allow_all_guard_lets_hook_through() {
        let n = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        runner(Some(Arc::new(AllowAllHookGuard)), n.clone())
            .run(&ctx())
            .await
            .unwrap();
        assert_eq!(n.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn compose_quotes_spaced_args() {
        assert_eq!(
            compose("npm", &["run".into(), "build all".into()]),
            "npm run \"build all\""
        );
    }
}
