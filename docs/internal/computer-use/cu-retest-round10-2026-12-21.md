# Computer Use 真机复测 · R10 明细（2026-12-21）

> 被测对象：`crates/laji-tools/bin/laji-cu` md5 `ff266f34300949c104a1838785e54609`（1,745,896 B，12-21 12:08）
> 证据目录：`/tmp/cu-retest/r10/`（`logs/`、`html/`、`shots/`）
> 只测不改码、不提交、不推送。边界：未动默认 profile Chrome、未动「上海东方明珠」标签、未动「Computer Use 验收清单」、未动老测试 Chrome pid 59244、未删 R7 夹具笔记。

## 0. 冻结门与轮次有效性（先讲清，避免误读）

| 时点 | laji-cu md5 | 引擎 laji md5 | HEAD | 脏项 | 结论 |
|---|---|---|---|---|---|
| start 门 | `ff266f34…`（1,745,896 B，12:08） | `77aa3277…`（25,214,800 B，12:08） | `85d39e9` | 101 | 基线 |
| 轮内监测（13:17:25） | `ff266f34…` 未变 | **`c7d11334…`（25,214,816 B，13:15）** | `85d39e9` | 102 | 引擎被**并行重建** |
| 收工门（13:19:28） | **`0c83f51a…`（1,764,280 B）** | **`477d969a…`（25,231,328 B，13:18）** | `85d39e9` | 104 | **驱动也被并行重建** |

**门判定：不一致 → 本轮不成立为"封闭样本"。** 驱动二进制在 13:18–13:19 之间被并行构建覆盖（13:17:56 采样仍是 `ff266f34`，13:19:28 已变 `0c83f51a`），被测构建**已不存在于工作区**。

差异来源已定位，不是本轮动作造成的：

- 测试期间有**另一个进程在同一仓库改码并重建**：pid 65837 在改 `crates/laji-tools/src/computer_use.rs`、`computer_use/helper.swift`；pid 69195 在改 `crates/laji-runtime/src/desktop/evidence.rs`、`desktop.rs`，并执行 `cargo test` + `cargo build --release`（收工时 pid 69602/70145 仍在跑）。
- 源码 mtime：`helper.swift 13:12`、`monitor.swift 13:10`、`main.swift 13:12` —— 均**晚于**被测二进制的 12:08。

因此本轮结论的效力边界写清：

1. **驱动侧真机数据全部属于 `laji-cu ff266f34`**（13:17:56 采样仍一致；所有测量发生在 13:09–13:16）。但**该构建已于 13:18–13:19 被并行重建覆盖为 `0c83f51a`，无法再复跑对照** —— 这是本轮"非封闭"的实质后果。
2. **引擎 `laji` 在轮内被第三方重建两次（13:15、13:18），本轮一次都没有调用引擎**，故引擎门漂移不影响本轮任何测量数值。
3. **代码级结论对应"13:12 时刻的工作区源码"**，不必然等于 `ff266f34` 的内嵌逻辑 —— 凡涉及代码的条目，本文都分别标注「源码现状」与「二进制实测」。

## 1. 首屏：五项重新判定（对 R8/R9 旧判定的更正）

| # | 项 | R8/R9 旧判定 | **R10 重新判定** | 关键证据 | 样本 |
|---|---|---|---|---|---|
| 1 | 备忘录非空正文追加 | 5 次独立写入实验均未落地（P0） | **归因更正：不是"读回滞后"，是"派发到 AX 层后无落地 + 守卫连锁拦截"；"5 次独立写入实验"的说法撤回** | `r10/logs/r10_notes_controlled.json` | 1 写 + 5 定时回读 + 换 run 1 次 |
| 2 | canvas 拖动闭环 | 3/3 ok、`up=0`，"ok 即通过" | **推翻旧判定：正确 pid 下 5/5 事件全闭环、up 坐标=释放点；旧 `up=0` 是"打错实例"所致，不是驱动不派发释放** | `r10/logs/r10_drag.json`、`shots/`、多实例解析取证 | 6（含 1 跨元素负例） |
| 3 | 未运行应用授权等待 120 s | `E_APP_DENIED` 120,201 ms（P2） | **代码级确认旧版为固定 120 s 预算；但"timeout_ms 能收敛"在 `ff266f34` 上不成立（实测 72.5 s > 15 s）；且当前工作区源码已被改成 ≤15 s 预算制（未编译，不在被测二进制内）** | `r10/logs/r10_approval_probe.json`、`git diff`、R9 `r9_ui_single.json` | 2 次阻塞实测 + 代码全量 grep |
| 4 | AXPress 结果态 | 部分缺陷（2 有效样本） | **四态在协议层只落地两档：`dispatched` 与 `failed`；`verified` 实测 0/2 触发（开关值真变了也仍是 `dispatched`），`uncertain` 只以 error code 形式存在且本轮未构造出** | `r10_axpress_chrome.txt`、`r10_axpress_toggle_retry.txt` | 3 正例 + 2 负例 + 3 重试对照 |
| 5 | 性能口径 6.85 ms | 未标注口径 | **重新标注：6.85 ms = 驱动调用耗时，不含 220 ms 脚本等待、不含模型；新增三行口径表（§6）** | 本轮逐动作 trace | 见 §6 |

## 2. 第 1 项 · 备忘录 P0 归因纠正（一次受控实验，不是五次独立写入）

**旧说法撤回**：R9 的"5 次独立写入实验"实际是 1 次真派发 + 4 次被守卫拦住，不构成 5 个独立样本。R10 改为一次受控实验，先固定 1 次写，再用 5 个时间梯度回读。

夹具：Notes 里既有笔记 `R8-B 手动点击正文 Hello 🙂 《尾标 R8-B-END》 R8-SUFFIX-001`（用户指定保留，未删）。实验序列（`r10/logs/r10_notes_controlled.json`）：

| 步 | 动作 | 结果 |
|---|---|---|
| S2 | 前置探针 | `chars=48`、`value_len=47`、`sel=CFRange(0,0)`、`role=AXTextArea` |
| S3 | **只发 1 次** `write type` | **192.5 ms**，`E_WRITE_UNCERTAIN` / `AX_PENDING 输入已下发，无法核实内容…` |
| S4-1..5 | 连续 `read` 回读，间隔 200 / 500 / 1000 / 2000 / 4000 ms | **5/5 字数恒为 48**，`tail_in_value=false`，正文头仍是原 47 字符 |
| S5 | 同一 run 内再 `read`（31 ms） | `ok:true`（读取本身正常） |
| S6 | 同一 run 内再 `write` | **0.5 ms 被守卫拦**：`上次输入未核实，请用 read full=true 核对` |
| S7 | 换 run（`r10-notes-2`）再写 | 允许派发（172.7 ms），**仍 `AX_PENDING`** |
| S8 | 终态探针 | `chars=48`、`sel=CFRange(0,0)` |

**三件事分清（这是本轮要的答案）**：

- **派发了几次：2 次**（S3 一次 + S7 换 run 后一次）。
- **落地了几次：0 次**（5 个时间点字数零变化，且换 run 重派也不落地）。
- **被守卫挡住几次：1 次**（S6）。

**归因结论**：200 ms→4000 ms 五个梯度上字数完全不动、后缀不出现 → **不是"读回滞后"**（滞后会随等待时间变化）；同一 run 内 `read` 不能自愈守卫（S5 读成功但 S6 仍被拦），**必须换 run 才能解除守卫**，而换 run 后仍然派发不落地 → 故障点在"派发→AX 写入"这一段，不在回读与守卫。旧 R9 把"守卫拦截"混进"写入失败"里，导致把 1 个真派发说成 5 次。

**同轮附带发现（新，比原 P0 更危险）**：`key` 通道在备忘录上**静默假成功** ——

| 通道 | 回包 | 界面 |
|---|---|---|
| `key "a"` | `ok:true`、`via:"hid"`、43.6 ms | `chars` 仍 48，零变化 |
| `type "Z"` | `E_WRITE_UNCERTAIN` / `AX_PENDING`，175.3 ms | `chars` 仍 48 |

`type` 至少会报"无法核实"，`key` 直接回 `ok`。**发送/删除类动作若走 `key`，会拿到成功回执却没有生效。**

## 3. 第 2 项 · canvas 拖动闭环（推翻"ok 即通过"）

测试页 `/tmp/cu-retest/r10/html/drag.html`：记录 `pointerdown/pointermove/pointerup/pointercancel/pointerleave` 与 `mousedown/mouseup` 计数、down/up/cancel 坐标，并写进窗口标题（`R10 pd=… pu=… md=… mu=… d=… u=…`），保证可回读。

**新判定标准**：`down/move/up 三者齐全 且 up 坐标 = 释放点`。

| 样本 | 释放点 | 耗时 | 计数（pd/pm/pu/pc/pl · md/mu） | 判定 |
|---|---|---|---|---|
| d1 画布内 30% | (622.0, 537.7) | 341.8 ms | 1/20/1/0/0 · 1/1，up=600x399 | 通过 |
| d2 画布内 80% | (682.0, 565.7) | 405.5 ms | 2/45/2/0/0 · 2/2，up=660x427 | 通过 |
| d3 短拖 200 ms | (598.0, 528.3) | 211.9 ms | 3/57/3/0/0 · 3/3，up=576x389 | 通过 |
| d4 长拖 600 ms | (802.0, 631.1) | 606.3 ms | 4/94/4/0/0 · 4/4，up=780x492 | 通过 |
| d5 反向拖 | (442.0, 425.6) | 333.1 ms | 5/114/5/0/0 · 5/5，up=420x287 | 通过 |
| d6 **负例：释放到画布外** | (1198.0, 948.6) | 326.6 ms | 6/134/**5**/0/**1** · 6/6 | 预期行为，见下 |

结论分三层：

1. **驱动确实派发释放**：5/5 画布内样本 `pointerup` 计数逐个 +1，且 `up` 坐标与释放点逐像素吻合（如 d1 释放点 (622,537.7) → 页面 `up=600x399`，与 down (420,333) 的位移 = 释放点相对按下点的位移，误差 0）。
2. **跨元素释放**：d6 拖到画布外释放 → `pu` 停在 5、`pl`(=pointerleave) 变 1、`mu` 仍 6。即**没有 `pointerup`，只有 `pointerleave`**（页面虽在 down 时调用了 `setPointerCapture`，仍未收到 up）。所以页面侧必须用 `pointerleave` 兜底，不能只等 `pointerup`。
3. **R8 的 `up=0` 根因是打错实例，不是丢事件**（见下）。

### 附带发现（P1，新）：`app=<bundle>` 多实例解析到非前台实例

- 前 6 次拖动全部 `E_NOT_FRONTMOST`（0.3–0.6 ms）。
- `read app=com.google.Chrome` → **pid 59244**（12-18 的老测试实例，`active:false`，窗口标题还是旧的 `CU-DRAG down=0 up=0…`）。
- `read pid=64291` → 正确的 `R10 pd=0 …`；`list_apps` 显示 64291 `active:true`、59244 `active:false`。
- 显式传 `pid=64291` 后 6/6 全部 ok。

即：**同一 bundle 多开时，`app=` 会落到"先匹配到"的实例（可能是后台老实例），read/drag/click 全打在错进程上，且标题回读会把老窗口的标题当真。** 这同时解释了 R8 `up=0` 与 R6/R8 若干 Chrome 相关结果的可疑性 —— 旧报告"驱动不派发释放"的判断不成立。

## 4. 第 3 项 · 120 s 授权等待（代码级 + 实测）

### 4.1 代码级（分别标注源码现状 / 二进制）

| 事实 | 证据 |
|---|---|
| HEAD `85d39e9` 里确有 120 s 固定预算 | `git diff` 显示被删行包含 `(uptime - lastOpenedAt) < 120.0`；monitor 侧审批回调旧签名 `approvalPrompt = { key, name in }` 内含 `Date().addingTimeInterval(120)`（工作区已改，见下） |
| **当前工作区源码已改为预算制（未编译，不在 `ff266f34` 内）** | `helper.swift:1445` 新增 `approvalSeconds(_:) = max(0, min(timeout_ms ?? 15000, 15000)/1000 - 0.25)`；`helper.swift:1209` `ensureApproval(deadline: systemUptime + 14.75)`；`helper.swift:1453` 由 `args["timeout_ms"]` 推导 `approvalDeadline`；超时改抛新码 **`E_APPROVAL_TIMEOUT`**（旧版超时走 `E_APP_DENIED`）；`main.swift:402` 自测 `approvalSeconds(15000)<15 && approvalSeconds(120000)<15 && approvalSeconds(100)==0` |
| 审批闸门条件 | `helper.swift:1210-1258`：`!prefs.enabled → E_APP_DENIED`；`askPolicy=="allow_all" → 直接放行`；`per_app` 且已有 denied → `E_APP_DENIED`；`guard MonitorDock.started, let cb = approvalPrompt else { return }`（**headless 不弹审批、按本次放行**）；decision nil → 超时 |

`addingTimeInterval` 全量（当前工作区，共 7 处）：

| 位置 | 值 | 语义 | 是否吃 `timeout_ms` |
|---|---|---|---|
| `helper.swift:2947` | `quietUntil + seconds` | 人接管静默窗 | 否（隔离开关） |
| `helper.swift:3368` | `hideAt + (captureRun == nil ? 10 : 18)` | 覆盖层隐藏 | 否（UI 展示） |
| `helper.swift:3379` | `nextStill + 0.45` | 静态帧轮询间隔 | 否（采集节流） |
| `helper.swift:3477` | `nextStill + 1` | 同上（另一分支） | 否 |
| `helper.swift:3564` | `retryAfter + 2` | 采集失败重试退避 | 否 |
| `helper.swift:3641` | `start + max(50, timeout_ms)/1000` | `wait_change` 等待预算 | **是**（唯一正确消费 `timeout_ms` 的等待） |
| `helper.swift:3689` | `min(deadline, now + settleSec)` | 收敛到上一处 deadline | 间接 |

审批等待本身在旧版是**唯一不吃 `timeout_ms` 的等待**（固定 120 s），这也是"15 s 超时被拖到 120 s"的机制来源。

### 4.2 实测（`ff266f34`，UI 实例）

| 场景 | 参数 | 实测 | 结论 |
|---|---|---|---|
| `focus launch=true`（Freeform 未运行，冷启动） | `timeout_ms=15000` | **72,512.7 ms** 返回 `ok:true`（`frontmost:true`，pid 66516） | **`timeout_ms` 未约束该等待**：15 s 的预算，实测 72.5 s |
| 同上期间并发探针 | t=4 s 发 `status` | **22.5 ms 返回**，`front=Freeform` | 驱动 IO 不被阻塞，上层能拿到状态 |
| 同上期间事件 | 全程 | `events=[]` | **对上层是"静默"**：没有"等待中/进度"事件，只有最终一次性回包 |
| 阻塞中可停性 | 冷启动 Chess，6 s 时 `SIGTERM` | 进程 **0.0 s 退出**，调用方收到 `driver exited`（无 code） | **可停，但停得不干净**：拿不到 `E_INTERRUPTED` 之类的结构化回包 |
| 空闲态可停性 | 空闲 `SIGTERM` | 0.0 s 退出，exit code 0 | 正常 |
| 120 s 本身 | —— | **本轮无法复现**（见下） | 环境受阻 |

**为什么没复现出 120 s**：审批只在 `MonitorDock.started`（UI 实例）且 `askPolicy != allow_all` 且该 app 未被授权时发生；当前 `~/.laji/cu.json` 的 `approvals` 已把 14 个 app（含 `com.apple.freeform`、`com.google.Chrome`、`com.apple.Notes`）全部标为 `always`，日志亦为 `[policy] reload resolved=allow source=file` → **审批路径直接放行**。R9 的 120,201 ms 是在当时未被授权的应用上取的，属同一二进制（`ff266f34`）的既得数据，可作为"旧版固定 120 s"的实测佐证，但不重复计入本轮样本。**未为了凑数字去改用户授权配置。**

### 4.3 "统一剩余预算"改动点（只给位置，不改码）

1. **审批预算**：`helper.swift:1209-1258` `ensureApproval` 已改为 `deadline` 入参 + `approvalSeconds(timeout_ms)`（≤15 s，且预留 0.25 s 回包）——方向正确，需保证 `opWrite` 之外**所有**入口（`focus launch=true` 的 `helper.swift:1498`、`taskcore.swift` 的 `launch_app`、`opOpen`）都传同一 `deadline`，否则仍会各自为政。
2. **冷启动等待**：`helper.swift:1485-1515` 的 `focus launch=true` 分支在 `opOpen` 后没有按 `timeout_ms` 收敛（本轮 72.5 s 即此处），应把 `timeout_ms` 换算成 launch 预算，超时抛 `E_REOBSERVE`（可继续 read 窗口）而非无限等。
3. **等待期可见性**：审批/冷启动期间只有最终回包，建议在等待期 emit 一个 `{"event":"approval_pending"|"launch_pending"}`，让上层能显示"等待中"而不是静默。
4. **同源其它预算**：`wait_change`（`3641`）已吃 `timeout_ms`，建议把 `3368/3379/3477/3564` 四处的 UI/采集常量改为可配置，避免"驱动常量"与"上层预算"两套时钟。

## 5. 第 4 项 · AXPress 四态模型

协议里 click 类回包有 `verified:true|false` + `outcome:"verified"|"dispatched"`（`helper.swift:1550-1556`），`uncertain` 只存在于 `AXPress` 返回 `.cannotComplete` 时抛的 `E_WRITE_UNCERTAIN`（`helper.swift:1943`），`failed` 走各种 error code。

本轮构造与实测：

| 期望态 | 构造 | 回包 | 界面真值 | 是否可区分 |
|---|---|---|---|---|
| **verified**（真生效且已核实） | 系统设置「外观」页 CheckBox（`基于墙纸颜色调整窗口背景色调`）press ×2（含回滚） | `ok:true`、`via:axpress`、**`verified:false`**、`outcome:"dispatched"`（21.8 ms / 8.0 ms） | 值 **1→0→1 真的变了** | **不可区分**：值真变却仍报 `dispatched`，`verified` 档 **0/2 命中** |
| **dispatched（真生效）** | 系统设置侧栏行「外观」press | `ok:true`、`dispatched`（6.2 ms） | 右侧面板**真的切到外观**（出现 浅色/深色/自动/Liquid Glass/文件夹颜色） | 需回读才能确认 |
| **dispatched（零效果，负例）** | Chrome `计数按钮` / `无动作按钮` press | `ok:true`、`dispatched`（5.3 / 1.7 ms） | `count=0 noop=0` **纹丝不动** | 与"真生效"**同形**，只能靠回读 |
| **dispatched（空白处）** | `click_at x=1040 y=905 via=ax` | `ok:true`、`via:"ax"`、`dispatched`（0.9 ms） | 空白区域，零效果（命中 WebArea 也算成功） | 同上 |
| **failed** | `click_at x=1500 y=400 via=ax`（窗口外） | `ok:false`、`ax_press_failed`（7.9 ms） | 未动 | 可区分 |
| **uncertain** | 需 `AXPress` 返回 `.cannotComplete` | 本轮**未构造出**（需要目标 AX 服务无响应） | —— | 代码里以 `E_WRITE_UNCERTAIN` 错误呈现，与 `dispatched` 不同形 |

**判定：四态在协议层实际只落地两档。** `dispatched` 同时覆盖"真生效""零效果""按在空白处"三种现实，`verified` 因为"派发后立即比对 AXValue"的时序竞争**实测 0/2 不触发**（值确实变了，比较时还没刷新）→ 建议：开关类改为小延时轮询比对（如 60–120 ms 内最多 2 次），非开关类不要假装可核实，回包里显式给 `verified:false, outcome:"dispatched", needs_readback:true`。

### 5.1 未核实后的重试语义（最危险路径）

3 组重复：先 `axpress`（零效果），再换 `via=cursor` 点同一元素，看是否自动二次派发。

| 组 | axpress | cursor 后计数 | 结论 |
|---|---|---|---|
| R1 | 7.3 ms，`dispatched`，`count=0` | `count=1`（75.0 ms） | 只 +1 |
| R2 | 6.6 ms，`dispatched`，`count=1` | `count=2`（53.4 ms） | 只 +1 |
| R3 | 6.6 ms，`dispatched`，`count=2` | `count=3`（52.0 ms） | 只 +1 |

**结论：驱动不会在"未核实"后自动重放**（3/3 均为 +1，若自动重放会 +2）。安全，因为是否补点由上层/模型决定；但也意味着**如果上层盲目按回包 `ok:true` 认为点过了，就是真的没点**。回包里的 `note`（"仅确认 AXPress 已派发，请回读结果，勿自动补点"）是唯一提示。

## 6. 第 5 项 · 性能口径纠偏

`6.85 ms` 的旧口径**重新标注**为：**驱动调用耗时（单次 op 从写 stdin 到收到该 id 回包），不含脚本侧 220 ms 固定等待，不含模型推理，不含取帧**。

本轮实测的三行口径（`ff266f34`，本机 macOS 27.2.1 / 1920×1080@240Hz）：

| 口径 | 定义 | 实测（本轮） | 备注 |
|---|---|---|---|
| **A. 驱动调用耗时** | 单 op 往返 | `read` 8.6–13.1 ms（稳态）/ 78–238 ms（首帧）；`click`(axpress) 5.3–8.0 ms；`click`(cursor) 52–75 ms；`write type` 172.7–192.5 ms；`drag` 211.9–606.3 ms（≈ `duration_ms` + 30 ms）；`frame` **314–400 ms**；`status` 22.5 ms | 与 UI 复杂度弱相关，与"是否取帧"强相关 |
| **B. 含固定等待的动作间隔** | A + 脚本侧固定等待（历史 220 ms） | `click` 链 ≈ 227–295 ms/动作；`drag` ≈ 432–826 ms/动作 | 旧报告的 6.85 ms 属 A，不属 B |
| **C. 端到端（模型→动作→回读）** | 含模型首 token、推理、视觉编码 | **不可测**（缺 key/无 config/无本地模型服务，见 §7） | 不虚报 |

## 7. 驱动侧四项（"本轮能否验证"第一组）

| 项 | 要求 | 实测 | 判定 |
|---|---|---|---|
| 24 FPS 实际采集帧率 | 连续 30 s 数帧 | `frame` 回包 `capture:"screencapture_window"`、`frame_timing:{}`、`changed_cells:-1`，单帧 **314–400 ms**（n=5） | **机制不成立，非样本不足**：本机两种实例（headless 与 UI）都没有 SCK 流，每次都走 `/usr/sbin/screencapture` 子进程（`helper.swift:2460-2466`），等效上限 ≈2.5–3.2 fps，24 FPS 不可达 |
| 变化帧主动通知延迟 | ≥10 次 P50/P95 | `arm`（`observe_changes=1`）成功但 `frame_timing` 为空、`regional` 未生效（要求 `captureSource.hasPrefix("stream")`，`helper.swift:2541`） | **不可测**：`scene_changed` 由 Preview 流驱动（`helper.swift:3147-3158`），无流即无事件 |
| 静态画面复用命中率 | 60 s 内命中/请求 | `regional` 需 `streamBase != nil` 且 `observe_changes>0` 且前台，实测 `changed_cells:-1`、`detail:{}` → 复用分支未进入 | **不可测（0/—）**：缓存键依赖流帧对象同一性（`observedFrame?.overview?.image === rawImage`），无流即永不命中 |
| 局部高清截图耗时与尺寸 | 只给机制数据 | `detail` 为空（依赖 `RegionGrid.delta` 的 24×16 tile，同样需要流帧与前一帧）；全窗截图 `bytes 40,744–40,794`、`1200×934`、314–400 ms | **不可测（机制未激活）**；全窗截图数据可用作上限参考 |

> 说明：以上"不可测"是 `ff266f34` 在本机的**通道选择结果**（无回退即没有 24 FPS 流），不是没跑。要拿到这四个数字，需要在 `run`/`task` 上下文中让 `Preview` 起 SCK 流（`helper.swift:2430` `attach(…, captureRun:)` 的 run 非空），再重复本节四项。

## 8. 模型链路六项（"本轮能否验证"第二组）

前提核实（沿用用户已确认的事实，本轮未改动任何配置）：`~/.config/laji/config.toml` **不存在**；无 `settings.json`；`8799`、`11434` 均无服务在听。

| 项 | 本轮 | 要拿到数字**最少**需要什么 |
|---|---|---|
| 模型首动作延迟 | 不可测 | ① `~/.config/laji/config.toml`（或 `LAJI_CONFIG_DIR` 指向的目录）里至少一个可用 `[[model.profiles]]`：云侧 `provider="openai_compatible"` + `base_url` + `api_key_env`（并在环境变量里放该 key），或本地侧 `base_url="http://127.0.0.1:11434/v1"` + `api_key_required=false`；② `[model.routing] default=<该 profile>`；③ `./target/release/laji daemon start`；④ `./target/release/laji run "<一句会触发 computer_use 的任务>"`，从流式输出里取首动作时间戳 |
| 跨轮动作间隔 | 不可测 | 同上，另需 `laji runs` / 运行 trace 里逐 action 时间戳（两次动作之间的墙钟差） |
| 非流式连续执行 | 不可测 | 同上，且 profile 需支持非流式（或 `stream=false` 路径）；需一次 ≥5 动作的任务 |
| 多帧视觉历史 | 不可测 | 同上，且 `supports_vision=true`（`helper.swift` 走 `frame` 多帧入模）；需 GPU/内存允许 ≥2 帧 1200×934 |
| grounding（点击坐标准确率） | 不可测 | 同上 + 一个坐标可判定的夹具（如本轮 `drag.html`/`click.html` 已可作打分页） |
| 快速视觉判断 | 不可测 | 同上 + 帧来源必须是 SCK 流（否则 314–400 ms/帧 会把"快速"变成取帧瓶颈） |

**没有拿旧样本凑数**：以上六项本轮样本数均为 0，不计入任何成功率分母。

## 9. 首屏问题的答案：用户看到的卡顿来自哪一层

按本轮可测数据分层归因：

1. **取帧层（最大头，可测）**：`frame` 314–400 ms/次，且无 24 FPS 流。若上层是"截图→模型→动作"的循环，每步光取帧就 0.3–0.4 s；这是本机可测到的**最大单点延迟**。
2. **动作层（可测，中等）**：`click`(cursor) 52–75 ms、`write type` 172–195 ms、`drag` = `duration_ms` + 30 ms；`click`(axpress) 5–8 ms 很快但**零效果比例高**（Chrome 2/2、空白处 1/1），要靠回读兜底，回读再 +9–13 ms。
3. **预算层（可测，偶发但极长）**：未运行应用拉起 **72.5 s**、旧版审批 **120 s**，期间对上层**完全静默**。用户如果感觉到"卡住不动了"，最可能是这一类，而不是每步几十毫秒。
4. **模型链路层（不可测）**：缺 key / 无 config / 无本地服务，**无法判断**它对总延迟的贡献，不猜、不虚报。

## 10. 受阻与未覆盖（单列，不并入成败）

- **门不一致**：引擎 `laji` 轮内被并行重建（`77aa3277` → `c7d11334`，13:15），本轮按冻结规则不算封闭样本（详见 §0）。
- **120 s 审批未复现**：当前授权表全为 `always`，审批路径直接放行；未改用户授权配置去凑数字。
- **四态之 `uncertain` 未构造**：需目标 AX 服务无响应（`.cannotComplete`），本轮无可安全制造的场景。
- **24 FPS / 通知延迟 / 静态复用 / 局部高清**：SCK 流未激活（`capture:"screencapture_window"`），属机制未激活，非样本不足。
- **模型链路六项**：无 key / 无 config / 无本地服务，样本 0。
- **TextEdit 通道对照**：`target_not_found`（当时 TextEdit 未运行），未取得。
- **多实例解析**：只做了 Chrome 一例（2 实例），未覆盖"两个都活跃"的歧义分支。

## 11. 收尾核对

- 无残留 `laji-cu` 进程；`~/.laji/cu-ui.lock` 不存在。
- HEAD `85d39e9`，未 commit / 未 push；脏项 104（+3 为本轮文档：round10 明细、结论 v2 改写、并行方另有改动）。
- **收工门：驱动 `laji-cu` 已被并行重建为 `0c83f51a…`（1,764,280 B），被测的 `ff266f34` 已不在工作区**；引擎同为并行重建（`477d969a…`，25,231,328 B，13:18）。
- 老测试 Chrome **pid 59244 未杀、未动**（它的存在正是本轮多实例缺陷的证据）；本轮专用实例 pid 64291（`--user-data-dir=/tmp/cu-chrome-r10`）为自建。
- Notes 夹具 `R8-B …《尾标 R8-B-END》…` 未被改动（字数始终 48）；R7 粘贴复测笔记、「Computer Use 验收清单」、默认 profile、「上海东方明珠」标签均未触碰。
- 系统设置「外观」页 CheckBox 已**回滚到原值 1**（实测 1→0→1）。
- 收工前前台：**Freeform（无边记）** —— 本轮 `focus launch=true` 冷启动拉起，未关闭（避免干扰并行进行的其它工作）。
- 本轮自建：`/tmp/cu-retest/r10/`（`logs/`、`html/drag.html`、`html/click.html`、`shots/r10_approval_sheet_probe.jpg`）、脚本 `approval_probe.py`、`notes_controlled.py`、`notes_channel.py`、`drag_loop.py`；专用 Chrome 实例 pid 64291。
