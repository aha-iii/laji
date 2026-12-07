# cu-round2 part-P：策略层（状态机 + 通道回退 + 权限 UX）+ 平台抽象 + 文档

> 棒次：P 棒（C 棒合同落地）。基线：part-R（路由 / 信号）、part-A（任务核心 / 虚拟屏 / 闸门 / 徽标 / 审计）、part-B（三档 / 监视器坞）、part-C（CDP 定稿）。
> 写权：新建 `platform.swift`；扩展 `policy.swift`；挂钩改 `helper.swift`、`taskcore.swift`；自测出口改 `main.swift`。
> **未改**：`monitor.swift` 既有设计、`cdp.swift`、`shadow.m/h`、Rust 侧代码、构建脚本。
> 编译产物：`/tmp/cu-r2/P/laji-cu`；自有 FIFO `/tmp/cu-in-P`、日志 `/tmp/cu-P-out.log`；用户实例 59372 全程存活。
> 现场：本机锁屏（第三方靶在 AX 内为空壳），所有依赖肉眼 / 真实靶窗 AX 树的项一律标 **未验证（锁屏）**，未伪造通过。

## 0. 一句话结论

**策略层与平台抽象代码落地，编译零 error 零 warning；headless 下 `status` / `task list` / `policy status` 回包正常，三档切换、落盘、env 覆盖、非法值回落、none 档闸门拒绝均有真实回包证据；状态机离线单测跑通「AX 失败 → CDP 成功」与「三通道耗尽」两条轨迹；能力矩阵 JSON 输出，macOS 逐项标证据等级、Windows 标 `未在真机验证`。** 依赖真实靶窗 / 肉眼的端到端用例（起任务、串扰、徽标显隐、坞画面、回退到真实动作）受锁屏阻塞，留待解锁复跑。

## 1. 改动清单

| 文件 | 状态 | 内容 |
| --- | --- | --- |
| `platform.swift` | 新建 | `PlatformEvidence`（真机验证 / 仅实现 / 未在真机验证）、`PlatformCapability` / `PlatformCapabilities`、`PlatformDriver` 协议（能力声明 + click/type/key/read/capture/display 签名）、协议默认桩（抛 `E_PLATFORM_UNSUPPORTED`）、`MacOSDriver`（full，能力注前棒真机出处）、`WindowsDriver`（foreground-only，无运行实现）、`PlatformMatrix`（current / all / selfTestJSON） |
| `policy.swift` | 扩展 | `PermissionAdvisor`（中文权限引导结构化条目）、`ChannelFallback`（AX→CDP→cursor 降级记录 + 计数 + 落审计）、`FlowStep` / `FlowRecord` / `ExecOutcome` / `ActionExecutor` / `PlanResult` / `ActionPlanner`（plan→act→observe→verify→retry→done，N=3，聚合原因）、`opPolicy`（status/set）；`PolicyGate` 补 scroll 全局资源判定，错误 payload 带 level / required / switch_op；`setLevel` 同步刷新诊断来源 |
| `helper.swift` | 挂钩两处内 + 最小路由 | `opWrite` 入口过 `PolicyGate.check`；`opStatus` 带 `policy` 与 `permission_advice`；`dispatchOp` 加 `policy` 分支；未知 op 清单补 policy |
| `taskcore.swift` | 挂钩一处 | `BadgeOverlay.show()` 开头判 `FocusPolicy.shared.canShowBadge`，none 档不显示 |
| `main.swift` | 自测出口 | 新增 `--self-test platform / state / permission`；`ScriptedExecutor` 假执行器 |
| `docs/cu-architecture.md` | 新建 | 分层、数据流 mermaid、任务模型 / 显示分配、闸门与守卫、三档、坞与 LOD、状态机 / 回退、平台矩阵、错误码表、已知边界 |
| `docs/preview/round2-P/` | 新建 | 编译日志、五套自测 JSON、活体回包 15 条、能力矩阵、闸门静态证明、实例存活证据、验证脚本 |

未触碰：`monitor.swift`、`cdp.swift`、`shadow.m/h`、`scripts/`、Rust 侧、用户实例 59372 / 豆包 32155 / Chrome 3466 / Electron 9333。

## 2. 接口（类型名 / 字段沿用契约）

### 2.1 policy.swift

- `PermissionAdvisor.advice(axTrusted:screenCapture:inputTap:) -> [String:Any]`：`granted / missing / items[] / actions[]`；item 含 `capability / granted / setting_path / tick / restart_needed / note`。
- `ChannelFallback.shared`：`order = ["ax","cdp","cursor"]`；`record(from:to:reason:)` 同时写统计与 ActionFeed（`op:"fallback"`）；`snapshot() -> [counts,total,recent]`；`reset()`。
- `ActionPlanner.maxAttempts = 3`；`run(executor:) -> PlanResult`；`PlanResult.dict`：`ok / final_channel / attempts / max_attempts / trace[] / aggregated_reasons[]`。
- `opPolicy`：`{"op":"policy","action":"status"}` 返回 `level / source / diagnostics / fallbacks`；`{"op":"policy","action":"set","level":"none|notify|allow"}` 落盘；非法值回落 `notify`，回包 `invalid:true,raw:<原值>`。
- `PolicyGate.check(action:via:keyboardPolicy:)`：focus/activate/`keyboard_policy=activate` 需 `allow`；`via=cursor` 需 `allow`；scroll 仅 `none` 拒。错误 payload：`level / required / switch_op`。

### 2.2 platform.swift

- `PlatformDriver`：`static platformID`、`static capabilities()`；动作方法 `click(point:) / type(text:) / key(chord:) / read() / capture() / display()`。
- `PlatformMatrix.current() / all() / selfTestJSON()`。
- macOS 能力：`canBackgroundAX / canVirtualDisplay / canCDP / canInjectKeyboardToPid / canCaptureDisplay` 标真机验证（注 R/A/C 棒出处）；`canInjectKeyboardToPidActivation` 标仅实现；Windows 六项全部 `未在真机验证`，`foregroundInputOnly` 标 unverified。

## 3. 验收结果（锁屏下可做项）

证据目录：`docs/preview/round2-P/`。证据等级：**真机实测**（真实进程回包）/ **离线自测**（进程内假执行器或强制构造）/ **仅编译** / **未验证（锁屏）**。

### 3.1 编译零 warning / 零 error

命令：`LAJI_CU_OUT=/tmp/cu-r2/P/laji-cu bash scripts/build-computer-use-helper.sh`。

| 项 | 结果 | 证据 | 等级 |
| --- | --- | --- | --- |
| 退出码 | 0 | `build-clean.log` | 仅编译 |
| `warning:` 行数 | 0 | `build-clean.log` | 仅编译 |
| `error:` 行数 | 0 | `build-clean.log` | 仅编译 |
| 启动自检 status | `ok:true`，带 `policy` / `permission_advice` | `build-clean.log` 末尾回包 | 真机实测（headless 回包） |

### 3.2 headless 既有能力不回退 + status 带 policy 字段

| # | 请求 | 返回 | 证据 | 等级 |
| --- | --- | --- | --- | --- |
| P-1 | `{"id":1,"op":"status"}` | `ok:true`；`policy.level=notify,source=default`；`tasks:[]`；`permission_advice.granted=true` | `resp-a-1.json` | 真机实测（headless） |
| P-2 | `{"id":2,"op":"task","action":"list"}` | `ok:true,count=0,tasks:[]` | `resp-a-2.json` | 真机实测（headless） |
| P-3 | `{"id":3,"op":"policy","action":"status"}` | `ok:true,level=notify,source=default,fallbacks.total=0` | `resp-a-3.json` | 真机实测（headless） |

### 3.3 policy 三档切换 / 落盘 / env 覆盖 / 非法值回落

| # | 请求 | 返回 | 证据 | 等级 |
| --- | --- | --- | --- | --- |
| P-4 | `policy set level=none` | `ok:true,level=none,source=file,persisted=true` | `resp-a-4.json` | 真机实测（headless） |
| P-5 | `policy status`（none 后） | `level=none,source=file,diagnostics.fileRaw=none` | `resp-a-5.json` | 真机实测（headless） |
| P-9 | `policy set level=allow` | `ok:true,level=allow,source=file,persisted=true` | `resp-a-9.json` | 真机实测（headless） |
| P-10 | `policy status`（allow 后） | `level=allow,source=file,fileRaw=allow` | `resp-a-10.json` | 真机实测（headless） |
| P-11 | `policy set level=bogus` | `ok:true,level=notify,source=default,invalid:true,raw:"bogus"` | `resp-a-11.json` | 真机实测（headless） |
| P-12 | `policy status`（回落后） | `level=notify,source=file` | `resp-a-12.json` | 真机实测（headless） |
| P-13/14 | `policy set notify` → `status` | 回 `notify`，收尾恢复默认档 | `resp-a-13.json` / `resp-a-14.json` | 真机实测（headless） |
| P-env | 第二实例 `LAJI_CU_DISTURB=allow`，文件内 notify | `source=env,resolved=allow,fileRaw=notify,envRaw=allow` | `resp-b-21.json` / `live-env-out.log` | 真机实测（headless） |

> 配置文件 `~/.laji/cu.json` 测试前不存在；脚本收尾删除，未落残留配置。

### 3.4 none 档闸门：focus / via=cursor / scroll 被拒

实例档位 `none`（P-5 之后），三条路径均在动作执行前被 `PolicyGate` 拦下，未抬窗、未发真光标事件。

| # | 请求 | 返回 | 证据 | 等级 |
| --- | --- | --- | --- | --- |
| P-6 | `{"op":"write","action":"focus"}` | `ok:false,code:E_FOCUS_REQUIRED,level:none,required:allow`；中文提示含切换请求体 | `resp-a-6.json` | 真机实测（headless 回包） |
| P-7 | `{"op":"write","action":"click_at","x":100,"y":100,"via":"cursor"}` | `ok:false,code:E_FOCUS_REQUIRED,level:none,required:allow` | `resp-a-7.json` | 真机实测（headless 回包） |
| P-8 | `{"op":"write","action":"scroll","dy":-300}` | `ok:false,code:E_FOCUS_REQUIRED,level:none,required:notify` | `resp-a-8.json` | 真机实测（headless 回包） |

> 闸门在目标解析之后、归位校验 / 主屏闸门 / 任何事件投递之前；本批未触碰前台应用。

### 3.5 状态机单测（假执行器，离线）

`--self-test state`，证据 `selftest-state.json`。

| 场景 | 轨迹 | 回退 / 聚合 | 结论 | 等级 |
| --- | --- | --- | --- | --- |
| 第 1 次 AX 失败 → 第 2 次 CDP 成功 | `plan → act(ax) → observe(ax, fail) → verify(ax, fail) → retry(cdp) → act(cdp) → observe(cdp, ok) → verify(cdp, ok) → done` | `ax→cdp: element_not_actionable`；`final_channel=cdp,attempts=2` | N=3 上限内回退成功；轨迹步进与原因齐全 | 离线自测 |
| 三通道全失败 | ax `element_not_actionable` → cdp `target_not_found` → cursor `target_not_frontmost` | `attempts=3,ok=false`；`aggregated_reasons` 三条逐级原因，未吞错 | 跑满 N=3，聚合原因完整 | 离线自测 |

回退统计：`fallbacks.total=3`（ax:2, cdp:1），见 `selftest-state.json`。

### 3.6 平台能力矩阵

`--self-test platform`，证据 `selftest-platform.json`。

| 平台 | profile | 标注 | 结论 | 等级 |
| --- | --- | --- | --- | --- |
| macOS | `full` | 5 项能力标 `真机验证`（注 R/A/C 棒出处）；激活型键盘标 `仅实现` | 矩阵 JSON 结构完整，证据等级逐项落字段 | 离线自测（矩阵生成）；各项真机结论沿用前棒报告 |
| Windows | `foreground-only` | 5 项 `supported:false,evidence:未在真机验证`；`foregroundInputOnly` 亦 unverified | 无假装能跑的实现；协议默认桩抛 `E_PLATFORM_UNSUPPORTED` | 未在真机验证 |

### 3.7 权限引导（强制未授权构造）

`--self-test permission`（强制 `axTrusted=false, screenCapture=false, inputTap=true`），证据 `selftest-permission.json`。

- `granted:false,missing:["ax_trusted","screen_capture"]`；
- 两条 `actions` 中文可操作步骤：打开「系统设置 → 隐私与安全性 → 辅助功能 / 屏幕录制」，勾选运行 Laji 的进程，然后重跑实例；
- 每条 item 带 `setting_path / tick / restart_needed / note`。

> 真实本机 `status` 三项均已授权（`permission_advice.granted=true`，见 `resp-a-1.json`）；未授权文案由强制构造路径产出。

### 3.8 两处挂钩静态证明

证据 `gate-proof.md`。

1. `helper.swift:768` — `try PolicyGate.check(action: action, via: via, keyboardPolicy: kbPolicy)`，位于 `opWrite` 目标解析之后、归位校验之前。
2. `taskcore.swift:327` — `guard FocusPolicy.shared.canShowBadge else { visible = false; return }`，位于 `BadgeOverlay.show()` 开头。

### 3.9 既有实例存活

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| 用户实例 59372 | 全程存活（PPID 1，已运行 06:56:41） | `instance-59372.txt` |
| 自有 P 实例收尾 | TERM 退出，无自有孤儿 `cu-r2/P` 进程；fifo 已删；cu.json 已删 | `live-out.log`、脚本 trap 清理 |

## 4. 未验证（锁屏）与复跑命令

以下项本机锁屏无法取证，**不记通过**；解锁后按命令复跑：

```bash
# 非视觉回归（可直接重跑）
LAJI_CU_OUT=/tmp/cu-r2/P/laji-cu bash scripts/build-computer-use-helper.sh
/tmp/cu-r2/P/laji-cu --self-test platform
/tmp/cu-r2/P/laji-cu --self-test state
/tmp/cu-r2/P/laji-cu --self-test permission
bash docs/preview/round2-P/verify-live.sh

# 视觉 / 真实靶端到端（需解锁会话，靶窗 AX 子树可读后）
# - none 档徽标确不出现、notify/allow 档徽标跟随窗口；
# - 状态机回退接到真实 AX/CDP 动作（当前 executor 仅离线注入）；
# - 坞格画面、涟漪、HUD、失败红框；
# - 起 3 个 task 三屏互不重叠、100 动作 0 串扰。
```

| # | 阻塞项 | 说明 |
| --- | --- | --- |
| R2 | 锁屏 | 第三方靶 AX 为空壳，无窗口无子树；真实靶动作 / 徽标 / 坞画面均未取证 |
| R1 | CDP 平台限制 | 沿用 part-C：Enter 提交、⌘A 全选靠渲染器等价动作补全；菜单级快捷键未补全 |
| L1 | 隐藏离屏窗口 | 坐标点击 / 按窗截图不可用，只能元素句柄 AXPress；截图回退全屏 |
| — | 状态机接入真实驱动 | `ActionPlanner` 当前由离线假执行器验证；接到 helper 真实通道动作属下一步接线 |

## 5. 限制与偏差

- **状态机尚未接真实动作**：`ActionExecutor` 协议已留，当前自测用 `ScriptedExecutor`；helper 的 ax/cdp 通道包成 executor 并接入 planner，是下一步工作，本轮不冒充已接通。
- **徽标闸门只控显隐**：`none` 档 `show()` 直接 return，面板仍在 `init` 创建（既有结构未重构）；不创建面板的改动涉及 taskcore 构造路径，本轮按写权边界只加判定。
- **scroll 闸门口径**：仅 `none` 档拒绝全局滚轮；`notify` 档仍由既有「目标须前台」隔离闸口处理，未扩大拒绝面。
- **配置残留**：`policy set` 写 `~/.laji/cu.json`；自测与活体脚本收尾删除该文件，未污染用户配置。
- 未做：无限画布、Windows 实现、Rust 侧改造。
