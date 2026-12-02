//! **权限同一性契约**：prompt 自称的权限 == policy 实际执行的权限。
//!
//! 两条断言：
//! 1. 每个 mode 段的 `Permissions:` 声明行，必须等于 `laji_policy::mode_perm()` 的矩阵。
//! 2. `BuiltinPolicyEngine` 对写 / 执行 / 只读三类请求的实际决策，必须等于该矩阵。
//!
//! 这条测试上线第一天就会暴露"Ask 与 Debug 权限差异两边都没写"这类漂移。

use laji_core::{
    ApprovalMode, PolicyDecision, PolicyEngine, PolicyRequest, SandboxPolicy, ToolKind,
};
use laji_policy::{mode_perm, parse_permissions_line, BuiltinPolicyEngine, PermLevel};
use laji_system_prompt::{ASK_MODE, AUTO_MODE, DEBUG_MODE, PLAN_MODE, READONLY_MODE};

/// `(ApprovalMode, 该模式的 prompt 段正文)`
fn modes() -> [(ApprovalMode, &'static str); 5] {
    [
        (ApprovalMode::Ask, ASK_MODE),
        (ApprovalMode::Auto, AUTO_MODE),
        (ApprovalMode::ReadOnly, READONLY_MODE),
        (ApprovalMode::Plan, PLAN_MODE),
        (ApprovalMode::Debug, DEBUG_MODE),
    ]
}

#[test]
fn mode_prompt_declares_the_policy_matrix() {
    for (mode, section) in modes() {
        let declared = parse_permissions_line(section).unwrap_or_else(|| {
            panic!("{mode:?} mode section is missing a machine-readable `Permissions:` line")
        });
        assert_eq!(
            declared,
            mode_perm(mode),
            "{mode:?}: prompt declares {declared:?} but laji_policy::mode_perm says {:?}",
            mode_perm(mode)
        );
    }
}

fn same_variant(a: &PolicyDecision, b: &PolicyDecision) -> bool {
    matches!(
        (a, b),
        (PolicyDecision::Allow, PolicyDecision::Allow)
            | (PolicyDecision::Deny(_), PolicyDecision::Deny(_))
            | (
                PolicyDecision::RequireApproval(_),
                PolicyDecision::RequireApproval(_)
            )
    )
}

fn decide(
    engine: &BuiltinPolicyEngine,
    mode: ApprovalMode,
    tool: &str,
    kind: ToolKind,
    args: &str,
) -> PolicyDecision {
    engine.evaluate(&PolicyRequest {
        tool_name: tool,
        kind,
        arguments_json: args,
        mode,
        sandbox_policy: SandboxPolicy::Unrestricted,
        run_id: "parity",
        workspace_root: "",
        sandbox_fs_isolated: false,
    })
}

fn expected(level: PermLevel) -> PolicyDecision {
    match level {
        PermLevel::Allow => PolicyDecision::Allow,
        PermLevel::Approval => PolicyDecision::RequireApproval(String::new()),
        PermLevel::Deny => PolicyDecision::Deny(String::new()),
    }
}

#[test]
fn policy_engine_honors_the_matrix() {
    let engine = BuiltinPolicyEngine::default();

    for (mode, _) in modes() {
        let perm = mode_perm(mode);

        // 只读工具：永远放行（非网络工具，避免沙箱联网门控的干扰）。
        let read = decide(&engine, mode, "builtin:read_file", ToolKind::ReadOnly, "{}");
        assert!(
            same_variant(&read, &PolicyDecision::Allow),
            "{mode:?}: read-only tool must be allowed, got {read:?}"
        );

        // 写工具
        let write = decide(&engine, mode, "builtin:apply_patch", ToolKind::Write, "{}");
        assert!(
            same_variant(&write, &expected(perm.write)),
            "{mode:?}: write tool expected {:?}, got {write:?}",
            perm.write
        );

        // 执行工具（沙箱 Unrestricted + 无 allow 规则 → 完全由矩阵决定）
        let exec = decide(
            &engine,
            mode,
            "builtin:run_terminal",
            ToolKind::Execute,
            r#"{"command":"cargo test"}"#,
        );
        assert!(
            same_variant(&exec, &expected(perm.execute)),
            "{mode:?}: execute tool expected {:?}, got {exec:?}",
            perm.execute
        );
    }
}

/// 显式记录"Debug 与 Ask 在执行权限上不同"这一事实（A#5 的回归护栏）。
#[test]
fn debug_and_ask_differ_on_execute() {
    assert_eq!(mode_perm(ApprovalMode::Debug).execute, PermLevel::Allow);
    assert_eq!(mode_perm(ApprovalMode::Ask).execute, PermLevel::Approval);

    // 且两者 prompt 都真的把这点写出来了（否则 parity 测试在上一条会红）。
    assert!(DEBUG_MODE.contains("execute=allow"));
    assert!(ASK_MODE.contains("execute=approval"));
}
