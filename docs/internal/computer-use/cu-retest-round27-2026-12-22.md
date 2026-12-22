# R27 目标隔离验收与离线结果（2026-12-22）

> 本轮沿用 R26 宿主与 CLI（`laji` / `liblaji_host.dylib` 与 R26 同 md5），只换了新隔离驱动 `isolated/laji-cu`（`f182f8b9…`）。
> **真机没跑。** 条件仍不满足（无独立测试用户会话、无专用测试机），按任务书只在离线侧复核 + 只读证明。
> 全程未执行任何 GUI 动作、未启动 Chrome/Electron、未查询任何真实窗口、未发键鼠事件、未重编译、未改业务代码。

## 0. 结论摘要

| 项目 | 结果 |
| --- | --- |
| 五项离线门（你已跑过，本轮独立复跑） | **全通过**：102 / 13 / 3+18 / 3 OK / 11 OK，全部 exit 0 |
| 冻结三件 md5 | **与任务书一致**；`isolated/laji-cu` sha256 = `d8de541c…`，与 `test-cu-isolated-offline.py` 内的 pin 一致 |
| 3 次真二进制 `status` 取证（本轮补做） | **3/3 通过**：字段集恰好 `{restricted,version,ax_trusted,screen_capture,paused,stopped}`，`restricted=true`，无身份键 |
| 裸调 `laji-cu status` 挂住 | **调用方式不适用，不是缺陷**：argv 不是子命令，进程在 stdin 等 JSON 行 |
| R26 放行路径是否闭死 | **驱动层已闭死**：`boundRequest` 三段硬校验 + 单窗口约束 + 冲突参数在系统查询前拒绝；8/8 合成观察情形覆盖 |
| R26 的 `status` 残留观察 | **R27 已闭**：未绑定 status 从 16 键（含 `front` 等身份元数据）降到 6 键，无身份信息；**不需要再改** |
| 真机项（绑定成功 / 前后台 / 跨进程 / 可信点击 / 性能 / 用例 1–4） | **一律未验证**，本轮不产出任何性能数字 |

## 1. 条件判定：仍不具备真机条件

| 判据 | 实测（`session-readiness.log`） | 结论 |
| --- | --- | --- |
| 图形会话数 | `who` 只有 `lucongming console`（12-05）+ `lucongming ttys000`；`/dev/console` owner = `lucongming` | 只有主会话 |
| 本地账号 | `dscl . -list /Users UniqueID` → 仅 `lucongming uid=501` | 无测试账号 |
| 专用测试机 | 可见环境只有本机 macOS 与一台 Linux 云主机（无 CG/AX/WindowServer） | 无专用测试机 |
| 候选端口 | 9476 / 9486 / 5294 均 **0 listeners** | 空闲（只为随时可起做准备，本轮未绑定） |
| 构建工具 | `cargo/rustc` 无进程 | 未触发编译 |
| dev 进程 | 81884 / 81888 / 81890 在跑 | 未触碰 |
| 屏幕 | `CGSSessionScreenIsLocked = False` | 未锁屏 |
| 用户 Chrome | pid 95993 存活 | 未退出/激活/检查/恢复/修改 |
| 环境 | HEAD `accbc36`，dirty 97 | 与本轮开工时一致 |

**关于"隔离驱动 fail-closed 能否替代会话隔离"：不能。** fail-closed 约束的是驱动自身的动作边界（它保证"不确认就不动手"），但替代不了会话隔离要解决的问题：单会话下任何第二条 Chrome 都与用户 Chrome 共处同一 CG 窗口列表与同一 AX/录屏授权空间，R25 的 `apps.first` 类误绑正是这个共享列表带来的；绑定负测还要求两个**受控同名窗口**，在单会话里构造它们就必然与用户实例混列。因此本轮仍**只做只读证明**，不发写命令、不做 GUI 动作。

## 2. 冻结版本门

`versions-frozen.log`：

| 文件 | md5 | sha256 | 尺寸 | mtime |
| --- | --- | --- | --- | --- |
| `target/release/r27/laji` | `52490e742f58ca41803a0b1ce1702392` | `92442b14…` | 25,306,400 B | 15:32:56 |
| `target/release/r27/liblaji_host.dylib` | `7f4049fe408f3c5bee274d549b11f388` | `f46501bf…` | 22,279,552 B | 15:32:24 |
| `target/release/r27/isolated/laji-cu` | `f182f8b9633c3f0f2fc57f38e63788c4` | `d8de541c75b5d7c3ee0995646bef4840caff02596dc83029fd4c29206a973a29` | 2,029,128 B | 16:03:52 |

两项结构事实：

1. 宿主两件与 R26 同 md5，**只有隔离驱动被重编**——与任务书"沿用宿主与 CLI、只重编隔离驱动"一致，本轮验的增量就是驱动。
2. **`target/release/r27/` 下没有常规 `laji-cu`**，只有 `isolated/laji-cu` 一份（R26 目录里常规与隔离两份并存、md5 不同、尺寸相同）。R26 报告里"混用常规驱动会立刻退回不设防"的风险面，在 R27 的目录结构上已经不存在于该目录。

## 3. 五项离线门（引用 + 本轮复跑）

未触发编译：swift 两个用例直接用已生成的 `/tmp/cu-r27-target`（16:12）、`/tmp/cu-r27-owner`（16:12）；python 全部 `-B`。

| 门 | 命令 | 结果 | exit | 日志 |
| --- | --- | --- | --- | --- |
| A 目标隔离 | `/tmp/cu-r27-target`（源 `scripts/test-cu-target-scope.swift`，纯伪造窗口） | `102 target isolation checks passed` | 0 | `gate-a-target-isolation.log` |
| B 点位归属 | `/tmp/cu-r27-owner`（源 `scripts/test-cu-point-owner.swift`，纯伪造窗口） | `13 point ownership tests passed` | 0 | `gate-b-point-ownership.log` |
| C 隔离驱动离线 | `python3 -B scripts/test-cu-isolated-offline.py` | `3 restricted status schemas and 18 offline refusals passed` | 0 | `gate-c-isolated-offline.log` |
| D 绑定脚手架 | `python3 -B scripts/test_cu_retest_scope.py` | `Ran 3 tests … OK` | 0 | `gate-d-retest-scope.log` |
| E 评分 oracle | `python3 -B scripts/test_computer_use_e2e.py` | `Ran 11 tests … OK` | 0 | `gate-e-e2e.log` |

A 从 R26 的 44 项增到 102 项，新增 58 项集中在"合成窗口观察值"一侧（见 §5）。

## 4. 你那条观察：裸调 `laji-cu status` 挂住

### 4.1 三次真二进制 status 取证（本轮补做，正确调用方式）

调用形式：`printf '{"op":"status"}\n' | LAJI_CU_UI=0 env -u LAJI_CU_TEST_WINDOW <binary> --headless`。三种未绑定形态各一次（`gate-f-status-forensics.log`）：

| 场景 | `LAJI_CU_TEST_WINDOW` | 回复 |
| --- | --- | --- |
| 环境变量缺失 | 未设置 | `{"ok":true,"id":0,"data":{"ax_trusted":true,"paused":false,"restricted":true,"screen_capture":true,"stopped":false,"version":"0.1.0"}}` |
| 环境变量为空 | `""` | 同上，字段集相同 |
| 环境变量畸形 | `0:0:invalid` | 同上，字段集相同 |

三次都满足：`ok=true`、字段集**恰好**等于 `{restricted,version,ax_trusted,screen_capture,paused,stopped}`（6 键，`extra_keys=none`）、`restricted=true`、除 `version` 外全为 bool。与你期望的 schema 完全一致。

### 4.2 裸调为什么挂住（不是缺陷）

驱动是**stdin 的 JSON 行协议**，argv 位置上的 `status` 不会被当成子命令解析。实测三种形态：

| 形态 | 实测 |
| --- | --- |
| `laji-cu status`，stdin 保持打开 | 5 秒内不退出（复现你看到的挂住），只输出 `laji-cu 0.1.0 ready`；SIGTERM 后 exit 0 |
| `laji-cu status`，stdin=/dev/null（EOF） | 立即 exit 0，只输出 `laji-cu 0.1.0 ready`，无 JSON |
| `laji-cu`（无参数），stdin=/dev/null | 立即 exit 0，同上 |

**结论：脚本内通过（门 C 的 3 次 schema）+ 本轮 3 次真二进制取证通过；裸调子命令方式不适用，不记为失败。** 你那次挂住是交互终端把 stdin 开着，进程在读下一行 JSON，无副作用（本次同形态复现，SIGTERM 干净退出）。

## 5. 重点复核：R26 的放行路径是否真的闭死

### 5.1 代码级：三段硬校验 + 绑定重写

`crates/laji-tools/computer_use/targetscope.swift:30-39`：

```swift
func boundRequest(_ op: String, _ req: [String:Any],
                  observe: (pid_t) -> Observation?) -> [String:Any]? {
    guard permits(op, req), let live = observe(pid),
          live.pid == pid, live.bundle == "com.google.Chrome",
          live.window == window, live.title == title else { return nil }
    if op == "write", req["action"] as? String == "click_at", !live.frontmost { return nil }
    var bound = req
    bound["pid"] = Int(pid)
    return bound
}
```

观察值只能由驱动自己构造，`Observation` 注释写明"never decoded from a request"。`helper.swift:4952-4960` 的 `observeTestWindow` 要求：`NSRunningApplication` 存在、`!isTerminated`、bundle **精确等于** `com.google.Chrome`、`frameWindows(pid).count == 1`、id 与 title 取自该 pid 的 topmost 窗口、并实测 `isFrontmost(pid)`。

另外两处 fail-closed 单窗口闸：`helper.swift:934`（`opGetApp`）与 `helper.swift:964`（`opRead`）——受限下 `windows.count != 1` 直接 `E_TARGET_MISMATCH`，不给"多窗口里挑一个"的空间。

对比 R26：`findApp` 的 `apps.first`（`helper.swift:193`/`:212`）是"名字对上就选第一个"；R27 的写路径已经不再经过"按名字选实例"，而是"绑定值 → 观察值 → 四项相等 → 覆盖 pid"。这就是 R25 事故通道被关掉的位置。

### 5.2 合成窗口观察值覆盖（102 项内逐项对位）

| 情形 | 覆盖方式 | 证据行（`scripts/test-cu-target-scope.swift`） |
| --- | --- | --- |
| 正确绑定 | `bound?["pid"] == 52` 且 observe 只被调 1 次，六个 op（ping/frame/read/get_app/write·focus/write·click_at）各一次 | 55-63 |
| PID 错 | `observed(51)` → `boundRequest == nil`（六 op 全覆盖） | 64-67 |
| 窗口错 | `observed(52, 99)` → nil | 64-67 |
| 标题错 | `observed(52, 23, "other")` → nil | 64-67 |
| 进程退出 | observe 返回 `nil`（进程不活/已终止，对应 `helper.swift:4953` 的 `!isTerminated` 守卫） | 64-67 + `helper.swift:4953` |
| 前台身份变化 | `click_at` 在 `front:false` 时拒绝；`focus` 仍允许（前台转移不等于目标错） | 71-72 |
| 错误 bundle | `observed(bundle:"other")` → nil | 64-67 + `helper.swift:4954` |
| 冲突参数在查询系统前被拒 | 用 `never` 闭包 `fatalError("invalid request reached OS query")`：错误 title/page/pid、bool 型 `frame_window`/`window`、`app:"other"`、`monitor` 各 action、`frame_revision` 为 bool 或 -1 —— 全部在触达系统查询之前返回 nil | 73-86 |

另有 `permits` 侧覆盖（23-47）：scope 解析的 7 种畸形输入、非 `cursor` 的 click、8 种越界 action（key/type/navigate/open/click/set_value/doubleclick/switch_tab）、8 种越界 op（open/cdp/sequence/watch/inject/screenshot/shadow/list_apps）、`force`/`source_binding` 拒绝。

### 5.3 行为级（真二进制，只读，27/27 拒绝）

`gate-g-bound-refusals.log`：绑定到**不可能存在**的目标，只发只读 op 与冲突参数，共 27 条请求，全部 `E_TARGET_MISMATCH`：

- `bound:non-existent pid`（`999999:1:R16 本地验收`）× 9 条：ping / frame / read / get_app / list_apps / monitor·status + 3 条冲突参数（`pid:1` + 错标题、`frame_window:true`、`write/click_at` + `frame_pid:999999` + `via:ax`）
- `bound:shell pid`（存在但不是 Chrome）× 6
- `bound:malformed window`（`999999:abc:…`）× 6
- `bound:wrong title` × 6

### 5.4 边界（必须说清）

以上证明的是**拒绝侧闭死**。**接受侧**（真实测试 Chrome 上 `ping` 返回 `{"restricted":true,"pid":<该进程>,"window":<该窗口>}`，随后 `frame/read/write` 真的落到该窗口）仍然**未验证**——它需要真实窗口，本轮不允许、也没有条件构造。

## 6. 启动期副作用门（不碰用户环境的结构性证据）

`crates/laji-tools/computer_use/main.swift:663-700`：

| 行为 | 条件 | 对隔离构建的含义 |
| --- | --- | --- |
| `installShadowCleanup()` / `Shadow.shared.recover()` / `watchForDeadInstance` | `if !hasTestWindowRestriction` | 隔离构建恒带限制（`?? ""`），**不恢复旧影子窗口、不清理别的会话** |
| `InputGate.shared.install()`（全局输入监听） | `if !missingTestWindowBinding` | 环境变量缺失/为空/不可解析时**不装 tap**；只有合法绑定才装（真机需要它判人工接管） |
| `UIInstanceLock.claim` + `MonitorMenu.install` + `MonitorDock.start` | `wantUI && !hasTestWindowRestriction` | 隔离构建**不抢共享 UI 实例、不装 monitor 菜单、不启控制条** |
| `wantUI` | `missingTestWindowBinding → false` | 绑定不可解析时即使不加 `--headless` 也不起 UI |
| pidfile 写入 | `if !hasTestWindowRestriction` | 隔离构建不写 pidfile |

实测配合：全部探针 `--headless` + `LAJI_CU_UI=0`；跑完后 `pgrep -fl cu-retest/r27` 为空，无残留实例。

## 7. R26 残留观察的结论：已闭，不需要再改

| | 未绑定 `status` 的字段 |
| --- | --- |
| R26 隔离驱动（`17017c24`，2,027,336 B） | **16 键**，含 `front`（前台应用身份）、`snapshots`、`tasks`、`permission_advice`、`policy`、`input_tap`、`os`、`control_scope`、`desktop_control`、`human_idle_ms`、`pause_on_human` |
| R27 隔离驱动（`f182f8b9`，2,029,128 B） | **6 键**：`restricted/version/ax_trusted/screen_capture/paused/stopped`，**无身份键** |

代码上是有意为之：`helper.swift:4964-4971` 的受限分支注释写着 *"Never construct opStatus: even a transient snapshot includes unrelated metadata."*，直接构造最小字典返回，不去问 `opStatus`。

**判断：R26 提的"让 status 要求绑定或降级输出"里的下半句已经实现，不需要进一步改代码。** 理由：(1) 输出已无前台身份、无窗口事实、无权限明细；(2) 保留"未绑定也能 `status`"对离线取证与预检是必要的（本轮的 3 次取证、门 C 都依赖它）；(3) 真正要防的是"漏出环境事实"，已由字段集白名单闭死。建议只保留一条回归断言——受限 `status` 的键集必须**恰好**是这 6 个（门 C 已按 exact set 校验），R28 起不要再给它加字段。

## 8. 真机项：逐条未验证

| 任务项 | 状态 |
| --- | --- |
| 真实窗口绑定成功（`restricted:true` + pid/window 与真实测试 Chrome 一致） | **未验证** |
| 前后台切换（`click_at` 的 frontmost 前置） | **未验证** |
| 跨进程隔离（同名窗口下绑 A 指定 B 被拒） | **未验证**（只做了不可能存在的 pid 的只读拒绝，27/27） |
| 可信点击、`confirm → next×8 → finish`、`checks=1`、`wrong=0`、`count=8`、`finished=true` | **未验证** |
| `handoff_local_first` / `handoff_local_finish`、桌面零规划、点击只在 A | **未验证** |
| 用例 2 错误页名负测（`target_mismatch`、两页零效果） | **未验证** |
| 用例 3 `keep-unchecked` / `verify-failed`（只允许首击） | **未验证** |
| 用例 4 扩到 5 次 | **未验证**（前置安全门未开） |
| 性能（首击、末次前进→结束、结束→回复、规划次数、图数） | **未验证**，明示不提供数字 |
| `input_transport: isolated_renderer`、`counter_task_ok` / `counter_stop_ok` 分列 | 契约在位（`scripts/cu_retest_scope.py:74`、`scripts/computer-use-e2e.py:19`/`:49`），**无样本** |

**不会用模拟观察值替代真实证据**：§5.2 的合成 `Observation` 只证明决策函数，§5.3 的只读拒绝只证明拒绝侧，两者都不构成"绑定成功"的证据。

## 9. 绑定负测可行性（结论与 R27 增量）

结论不变：**可行，但必须换环境；本机不可行**（理由见 §1）。R27 带来的增量与注意事项：

1. **单窗口约束更严**：`observeTestWindow` 要求 `frameWindows(pid).count == 1`。负测时每个测试 Chrome 只能有**一个**窗口——好消息是"两个进程各一个同名窗口"本身就是最小负测形态；坏消息是任何 popup/下载/权限气泡都会让该进程整体 fail-closed（不是误点），租约开始时要先确认窗口数。
2. **绑定值是 process-lifetime 的**：`TestWindowScope` 由环境变量在进程启动时读入，注释写明"no JSON parameter can set, update or release this binding"——改标题/换窗口/换进程只能重启批次重新绑定，符合任务书"禁止自动重绑"。
3. **`: ` 分隔**：`raw.split(separator:":", maxSplits:2)`，标题里允许冒号，pid/window 必须是正整数，空标题被拒（7 种畸形形态在门 A 覆盖）。
4. 真机执行顺序仍是：先验端口空闲 → `Popen` 起测试 Chrome 并保留句柄 → 校验端口所有者/窗口 owner pid/唯一窗口/标题等于夹具预期 → `scope_environment` 两轮 ping → 注入环境变量。三个运行时风险（Popen pid 是否等于浏览器主进程 pid、topmost 窗口取值、`click_at` 需要 frontmost）仍需租约开始时用只读 ping/frame 先确认。

## 10. 证据与复现

证据目录：`/tmp/cu-retest/r27/offline/`

| 文件 | 内容 |
| --- | --- |
| `run_offline_gates.sh` | **一条命令复现全部门与探针**（A–E 门 + F status 取证 + G 拒绝探针 + 版本/环境/代码锚点快照），无 GUI、无编译 |
| `gate-a-target-isolation.log` | 102 项，exit 0 |
| `gate-b-point-ownership.log` | 13 项，exit 0 |
| `gate-c-isolated-offline.log` | 3 schema + 18 拒绝，exit 0 |
| `gate-d-retest-scope.log` / `gate-e-e2e.log` | `Ran 3` / `Ran 11`，OK |
| `gate-f-status-forensics.log` | 3 次 status 原文 + 裸调三形态 + R26/R27 键集对比 |
| `gate-g-bound-refusals.log` | 27 条只读拒绝逐条记录 |
| `status_probe.py` / `probe_refusals.py` / `lockstate.py` | 上述探针脚本（只读） |
| `versions-frozen.log` | 三件 md5+sha256+尺寸+时间、无常规 laji-cu、R26 对照 |
| `session-readiness.log` | git/构建工具/dev 进程/会话/账号/端口/锁屏/用户 Chrome 存活 |
| `code-anchors.log` | `boundRequest`、`observeTestWindow`、受限 status 分支、启动期门控的源码锚点 |

复现：`/tmp/cu-retest/r27/offline/run_offline_gates.sh`

## 11. 纪律声明

未触碰：用户 Chrome（pid 95993 存活，未退出/激活/检查/恢复/修改）、dev 三进程 81884/81888/81890、端口 9476/9486/5294（未绑定）；未换浏览器、未关任何个人进程、未移动任何窗口；未恢复旧影子窗口、未接管共享 UI 实例、未开放 monitor 指令、未绑定不装输入监听/不启控制条（§6 代码 + 实测）；未发全局键鼠事件、无 `pbcopy`、无 CDP 点击/聚焦/写入；未重编译（用 16:12 的预生成测试二进制）、未改业务代码、未提交、未新增凭据、未打印完整环境或私人窗口元数据（status 只记键名与布尔值）。仓库 dirty 数开工 97，收工后仅增加本报告一份（未改任何业务代码）。
