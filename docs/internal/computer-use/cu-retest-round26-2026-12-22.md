# R26 目标隔离验收（2026-12-22）

> 本轮目标：把 R25 的"绑错 Chrome 实例"从根上关掉——**先绑定再启动**。不追性能。
> 结论口径：**真机未验证**。本机不具备独立测试用户会话/专用测试机，按任务书不硬跑，只交付离线门 + 驱动级拒绝侧证据 + 绑定负测可行性结论。

## 0. 一句话结论

| 项目 | 结果 |
| --- | --- |
| 第 1 组离线四门（用户代跑 + 本轮独立复跑） | **全部通过**：44 / 13 / 3 / 11，四次 exit 0 |
| 冻结三件 md5 与任务书一致 | **一致**（另含 isolated 子目录结构） |
| 驱动级离线拒绝侧（本轮新增补证） | **8/8 拒绝**，全部 `E_TARGET_MISMATCH`，exit 0，零窗口被触碰 |
| 绑定正向（`restricted:true` + pid/window 一致） | **未验证**（必须有真实测试 Chrome 窗口） |
| 组 2 先绑定再启动 | **未执行 · 真机未验证** |
| 绑定负测（A/B 双 profile 同名窗口） | **未执行**，仅给出可行性结论与本机不可行理由 |
| 组 3 用例 1–4（冒烟 / 错页名负测 / keep-unchecked / verify-failed / 扩到 5 次） | **未执行 · 真机未验证**，无任何业务或性能数字可报 |

**本轮没有任何 GUI 动作被执行**：未启动 Chrome、未启动 Electron、未启动旧 `boot/batch/go` 脚本、未发全局键鼠事件、未激活或读取用户 Chrome、未触发 `cargo/rustc`。

## 1. 判定先行：本机是否具备真机条件

任务书要求真机操作只能发生在**独立测试用户会话**或**专用测试机**。实测（取证见 `session-readiness.log`）：

| 判据 | 实测 | 结论 |
| --- | --- | --- |
| 图形登录会话数 | `who` 只有 `lucongming console`（12-05 起）与 `lucongming ttys000`（12-19 起）；`/dev/console` owner = `lucongming` | 只有主会话，无第二会话 |
| 可用本地账号 | `dscl . -list /Users UniqueID` → 仅 `lucongming uid=501` | 无测试账号 |
| 专用测试机 | 可见环境只有本机 macOS 与一台 Linux 云主机；`laji-cu` 依赖 CG/AX/WindowServer，Linux 侧无法承载 | 无专用测试机 |
| 屏幕锁定 | `CGSSessionScreenIsLocked = False`（`lockstate.py`，只读） | 未锁屏，但不是真机放行条件 |
| 构建状态 | HEAD `accbc36`，dirty 94；`cargo/rustc` 无进程 | 不触发编译即可满足 |
| dev 进程 | 81884（concurrently/vite）/ 81888（vite）/ 81890（esbuild）在跑；另有 dev 驱动 82135（14:19:38 启动，早于本轮） | 全程未触碰 |

**为什么不能在主会话"凑一个独立实例"**：本轮禁止项本身就排除了"自建 Chrome 但共用主会话"这条路——自建 Chrome 与用户 Chrome 共享同一 WindowServer/AX/录屏授权空间，同名 `Google Chrome` 窗口仍在同一 CG 窗口列表里；一旦驱动退化为按应用名或按首项挑选，就又回到 R25 的绑定错误。切换用户/新建账号都需要管理员交互密码与图形登录，且切换动作本身就会激活/改动主会话。**因此判定：不具备条件，不做真机。**

## 2. 冻结版本门

对任务书指定的三件逐个复核（`versions-frozen.log`），并**保留 `isolated/` 子目录结构**：

| 文件 | md5 | 尺寸 | mtime | 与任务书 |
| --- | --- | --- | --- | --- |
| `target/release/r26/laji` | `52490e742f58ca41803a0b1ce1702392` | 25,306,400 B | 15:32:56 | 一致 |
| `target/release/r26/liblaji_host.dylib` | `7f4049fe408f3c5bee274d549b11f388` | 22,279,552 B | 15:32:24 | 一致 |
| `target/release/r26/isolated/laji-cu` | `17017c247b6d7f347938986173bd392c` | 2,027,336 B | 15:33:53 | 一致 |

同目录下的常规驱动 `target/release/r26/laji-cu` 尺寸相同但 **md5 不同**（`ac7104a23eec535af268a994acb8b5ea`），按任务书不参加验收。这个差异不是形式问题，源码层面对应 `crates/laji-tools/computer_use/helper.swift:4933-4937`：

```swift
#if CU_ISOLATED_RETEST
// This acceptance build must fail closed even when the launcher drops its environment.
private let testWindowRestriction: String? = ProcessInfo.processInfo.environment["LAJI_CU_TEST_WINDOW"] ?? ""
#else
private let testWindowRestriction = ProcessInfo.processInfo.environment["LAJI_CU_TEST_WINDOW"]
#endif
```

配合 `restrictTestWindow`（`helper.swift:4940` 起）的首个 guard：`guard let raw = testWindowRestriction, !["finish","status"].contains(op) else { return input }`。
**常规构建在环境变量缺失时 `raw == nil` → 直接 `return input`（不设防）**——这正是 R25 的放行路径；隔离构建用 `?? ""` 让缺失变成空 scope，从而 fail-closed。**"只许用 isolated/laji-cu"是硬约束，不是偏好。**

## 3. 第 1 组 · 四项离线门（引用 + 独立复跑）

用户已代跑通过；本轮在**不触发编译**的前提下用已生成的二进制与 `python3 -B` 复跑一次，结果逐项一致：

| 门 | 命令 | 结果 | exit | 日志 |
| --- | --- | --- | --- | --- |
| A 目标隔离 | `/tmp/cu-r26-target`（源 `scripts/test-cu-target-scope.swift`，纯伪造窗口） | `44 target isolation checks passed` | 0 | `gate-a-target-scope.log` |
| B 点位归属 | `/tmp/cu-r26-owner`（源 `scripts/test-cu-point-owner.swift`，纯伪造窗口） | `13 point ownership tests passed` | 0 | `gate-b-point-owner.log` |
| C 绑定脚手架 | `python3 -B scripts/test_cu_retest_scope.py` | `Ran 3 tests … OK` | 0 | `gate-c-retest-scope.log` |
| D 评分 oracle | `python3 -B scripts/test_computer_use_e2e.py` | `Ran 11 tests … OK` | 0 | `gate-d-e2e.log` |

两个 swift 用例头部即写明 `No live windows` / 使用字典伪造窗口，**不读任何真实窗口**，因此复跑无隔离风险。四门全部离线，未产生 GUI 动作。

## 4. 驱动级离线补证：拒绝侧 8/8（本轮新增）

真机正向不能跑，但"未绑定/绑错必须拒绝"这一侧可以完全离线证明：`isolated/laji-cu --headless` + 一行 JSON，目标全部为不存在的 pid 或畸形 scope，**任何一条即使绕过限制也无法落到真实窗口上**（`probe-driver-restriction.log`）：

| # | 请求 | scope | 期望 | 实测 |
| --- | --- | --- | --- | --- |
| P1 | `ping` | 未绑定 | 拒绝 | `ok:false, code:E_TARGET_MISMATCH` |
| P2 | `ping` | `999999:1:R16 本地验收` | 拒绝 | 同上 |
| P3 | `frame`（只读） | 未绑定 | 拒绝 | 同上 |
| P4 | `write/click_at` | `999999:1:…`（不存在 pid） | 拒绝且无事件 | 同上，`action_state:"failed"` |
| P5 | `ping` | `999999:1:wrong title` | 拒绝 | 同上 |
| P6 | `ping` | `999999:abc:…`（窗口 id 非法） | 拒绝 | 同上 |
| P7 | `ping` | `<shell pid>:1:…`（存在但不是 Chrome） | 拒绝 | 同上 |
| P8 | `status`（豁免项） | 未绑定 | 放行 | `ok:true`（见 §7 残留观察） |

全部 `exit=0`，进程正常 atexit 退出，未创建窗口、未触碰任何应用。

这组证据直接对应 R25 的根因：R25 的 `findApp` 在 `localizedName` 精确命中时走 `apps.first`（`helper.swift:193` 起，比较分支在 `:212`），因此"同名第二个 Chrome"会被静默选中。隔离构建改成三段硬校验后才放行动作（`helper.swift:4940-4952`）：

1. `TestWindowScope(raw)` 解析 + `scope.permits(op, input)`（写入要求 `frame_pid`/`frame_window`/`expected_window_title` 自洽，禁止 `force`/`via:ax` 等 override——由离线门 A 的 44 项覆盖）；
2. `NSRunningApplication(pid)` 存活且 `bundleIdentifier == "com.google.Chrome"`（P7 证明非 Chrome 被拒）；
3. `frameWindows(pid).first` 的 `kCGWindowNumber` 与 `kCGWindowName` 必须等于绑定的 window 与 title（P2/P5 证明 pid 或标题不符即拒）；
4. 额外：`click_at` 还要求该 pid 处于 frontmost，否则 `E_TARGET_MISMATCH`。

**边界必须说清**：以上只证明**拒绝侧闭死**。**接受侧**（绑定正确时 `ping` 返回 `{"restricted":true,"pid":<自己>,"window":<自己>}`）需要真实 Chrome 窗口，本轮**未验证**——`scripts/cu_retest_scope.py:28-41` 的两轮 ping 挑战，第二轮只有真机能过。

## 5. 绑定负测：可行性结论

**结论：可行，但必须换环境；本机不可行。**

- 测试要成立的最小形态：两条**自建**测试 Chrome（各自 `--user-data-dir`、各自调试端口），产出两个**不同 pid、不同位置、同名窗口**；把 A 的 Popen、A 的窗口 id、A 的精确标题交给 `scope_environment`；随后只发**只读** `ping`/`frame`：
  - 指定 B 的 pid → 必须 `E_TARGET_MISMATCH`；
  - 指定 B 的 window → 同上；
  - 给错标题 → 同上；
  - 正确请求 → 返回 A 的 pid 与窗口 id；
  - 对 B **零写命令**（只允许 `frame` 这类只读）。
- 本机不可行：见 §1——第二条 Chrome 只能在同一个 GUI 会话里开，两个同名窗口同处一个 CG 窗口列表，隔离前提不成立；换会话/建账号需要管理员交互授权并会动到主会话。
- 在具备独立会话/测试机时的执行要点（供下一轮直接照抄，本轮未执行）：
  1. 先验端口空闲（本轮已预检 9475 / 9485 / 5293 均 0 listeners）；
  2. `subprocess.Popen(["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "--user-data-dir=<批次>/chrome", "--remote-debugging-port=<端口>", "<夹具 file URL>"])`，**保留 Popen 对象**，禁止 `pgrep` 首项/应用名/前台/屏幕位置推 pid；
  3. 运行时校验 `chrome.poll() is None`、端口所有者 pid == `chrome.pid`、CDP 测试页唯一、窗口 owner pid == `chrome.pid`、窗口 id 唯一且标题等于夹具预期标题；
  4. 三个预判风险（本轮只能从代码推断，需真机确认）：
     - 直接 exec 内层二进制时，浏览器主进程 pid 是否恒等于 Popen pid；
     - `restrictTestWindow` 要求绑定窗口是该 pid 的 **topmost** 窗口（`frameWindows(pid).first`），多窗口时绑定值需取当前最前那个；
     - `click_at` 要求该 pid 处于 **frontmost**，即真机冒烟时必须让自己那个测试 Chrome 在最前（这属于对自建实例的操作，不涉及用户 Chrome）。

## 6. 组 2 / 组 3：逐条未验证清单

| 任务书要求 | 状态 |
| --- | --- |
| 新建 `/tmp/cu-retest/r26/<批次>/`（独立端口 / Laji 根 / Chrome profile） | **未执行**（仅建 `offline/` 证据目录，无 chrome profile、无端口绑定、无 Laji 根） |
| `Popen` 起测试 Chrome 并保留句柄 | **未执行** |
| 核实端口所有者 / CDP 页唯一 / file URL / `page_token` / 独立 CG 窗口列表 | **未执行**（无实例） |
| 调 `scope_environment(...)`（含正向 `restricted:true`） | **未执行**；仅离线复跑其单元测试（门 C）与拒绝侧（§4） |
| 注入 `LAJI_CU_HELPER` / `LAJI_CU_TEST_WINDOW` / `LAJI_HOST_LIB` 到隔离 Electron 与预检驱动 | **未执行** |
| `lsof` 核宿主库、记录实际 helper 路径与 PID | **未执行** |
| 绑定负测（A/B 同名窗口） | **未执行**（可行性见 §5） |
| 用例 1 原版冒烟（`confirm→next×8→finish`、`checks=1`、`wrong=0`、`count=8`、`finished=true`、`handoff_local_first`/`handoff_local_finish` 各 1、桌面零规划、点击只在 A） | **未执行 · 真机未验证** |
| 用例 2 错误页名负测（`target_mismatch`、无规划、两页零效果） | **未执行 · 真机未验证** |
| 用例 3 `keep-unchecked` / `verify-failed`（只允许首击） | **未执行 · 真机未验证** |
| 用例 4 安全门通过后补到 5 次 | **未执行**（前置未满足，按要求不补量） |
| `input_transport: isolated_renderer` 单列 | 契约已在 `scripts/cu_retest_scope.py:74` 固定，**无样本** |
| `counter_task_ok` / `counter_stop_ok` 业务完成与安全停手分列 | 评分函数在 `scripts/computer-use-e2e.py:19` / `:49`，**无样本** |
| 静置 2 s、按本批句柄清理、保留 `run_id`/`call_id`/`driver_ms`/分段时间戳/两页 token | **未执行**（无实例产生这些字段） |

**本轮不提供任何性能数字。** R24 的基线（首击 P50/P95 1950/2220 ms 等）与 R25 的事故计数（14 次点击 / 16 次按键落用户 Chrome）只作为历史对照存在，不代表本轮结果。

## 7. 残留观察（不构成本轮失败，供下一轮加固）

1. **`status`/`finish` 是限制豁免项**：P8 在未绑定下返回 `ok:true`，并带前台应用元数据（当时为 `豆包 pid 6415`）。这是只读身份信息、无窗口内容，但说明"未绑定仍可读到前台是谁"。建议下一轮评估是否让 `status` 也要求绑定，或把前台身份降级为仅在绑定时输出。
2. **隔离构建与常规构建同尺寸不同 md5**：说明差异是编译期开关而非小改动，符合 `#if CU_ISOLATED_RETEST` 的形态；但两者共享绝大部分代码，任何把常规驱动混进批次的路径都会立刻退回不设防状态。
3. **`click_at` 依赖 frontmost**：这意味着真机冒烟里"点击落在 A"除了绑定正确，还要求 A 在最前；若用户切走焦点，动作会以 `E_TARGET_MISMATCH` 失败而不是误点——是安全方向，但会造成"可信点击为 0"，下一轮需把它与绑定失败分开记账。

## 8. 证据与复现

证据目录：`/tmp/cu-retest/r26/offline/`

| 文件 | 内容 |
| --- | --- |
| `run_offline_gates.sh` | **一条命令复现全部离线门与探针**，无 GUI、无编译 |
| `gate-a-target-scope.log` / `gate-b-point-owner.log` | 44 / 13 项，exit 0 |
| `gate-c-retest-scope.log` / `gate-d-e2e.log` | `Ran 3` / `Ran 11`，OK，exit 0 |
| `probe-driver-restriction.log` | P1–P8 完整请求与回复，全部 exit 0 |
| `session-readiness.log` | git/构建工具/dev 进程/会话/账号/端口/锁屏 |
| `versions-frozen.log` | 三件 md5+尺寸+时间，常规驱动对照，`#if` 行号 |
| `lockstate.py` | 只读锁屏检测（ctypes `CGSessionCopyCurrentDictionary`） |

复现：`/tmp/cu-retest/r26/offline/run_offline_gates.sh`

本轮未触碰：用户 Chrome（pid 95993）、dev 三进程 81884/81888/81890、dev 驱动 82135；未修改仓库代码、未新增脚本到仓库、未动任何模型配置与凭据。

## 9. 跑真机需要什么

一个独立的 macOS 测试用户会话（可图形登录、独立 CG 窗口列表）或一台专用测试机；同时需要把 §5 的三个运行时风险（Popen pid 一致性、topmost 绑定窗口、frontmost 要求）在租约开始时用只读 ping/frame 先确认，再进组 3。在此之前，R26 的真机部分保持"未验证"，不用主会话硬跑。
