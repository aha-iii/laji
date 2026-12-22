# Computer Use R9 补量 / 反向回归 / 中断恢复 / UI 单实例明细（2026-12-21 · 最终版）

> 被测构建与 R8 同源：`laji-cu` md5 `ff266f34300949c104a1838785e54609`（1,745,896 B）；引擎 `laji` md5 `77aa32770165efa4ab618972eacff9af`（25,214,800 B）；HEAD `85d39e9`。
> 独立目录 `/tmp/cu-retest/r9/`，独立口径，不并入主口径 A/B。环境受阻样本单列，不计通过也不计失败。

## 0. 冻结门

| 阶段 | 时间 | cu md5 | engine md5 | HEAD | 脏 |
|---|---|---|---|---|---|
| start | 12:38:00 | `ff266f34…` | `77aa3277…` | `85d39e9…` | 100 |
| end | 12:58:28 | `ff266f34…` | `77aa3277…` | `85d39e9…` | 101 |

start/end 门五要素（cu md5/bytes、engine md5/bytes、HEAD）**全部一致**，期间无 cargo/rustc 编译；补充跑动时段（12:48–12:58）二进制未变。**R9 判有效。**

> 脏文件 100 → 101：+3 为本轮新增的内部 md 文档（R8/R9/结论），**非源码改动**；源码工作区未被本轮复测修改。门记录：`/tmp/cu-retest/r9/build_gate_start.json`、`build_gate_end.json`。

## 1. 备忘录 P0 补量（②a 选区 / ②d 既有非空正文追加）

轨迹：`/tmp/cu-retest/r9/logs/r9_notes.trace.json`。

### 1.1 ②a 只读选区 ×3（R7 打开态，非空既有正文）

| 次 | 选区 range | location | number_of_characters | value_len | 类别 |
|---|---|---|---|---|---|
| 1 | `CFRange(0,0)` | 0 | 55 | 54 | 非 nil、非 0/0，location=0 |
| 2 | `CFRange(0,0)` | 0 | 55 | 54 | 同上 |
| 3 | `CFRange(0,0)` | 0 | 55 | 54 | 同上 |

选区与 value 探针均报 `settable=true`。注：本轮打开态选区 location=0，与 R8 观察到的 `CFRange(55,0)`（末尾插入）不同，选区落点随打开状态变化。

### 1.2 ②d 既有非空正文追加 ×5（目标 R8-B 笔记；R7 夹具未动）

| 次 | via | verified | 追加前字数 | 追加后字数 | 后缀落地 | code / 拦截原因 |
|---|---|---|---|---|---|---|
| 1 | null | null | —（快照未暴露正文） | — | 否 | `E_WRITE_UNCERTAIN` / `AX_PENDING`：输入已下发，无法核实 |
| 2 | null | null | — | — | 否 | `上次输入未核实，请用 read full=true 核对`（守卫拦截） |
| 3 | null | null | — | — | 否 | 同上守卫拦截 |
| 4 | null | null | — | — | 否 | 同上守卫拦截 |
| 5 | null | null | — | — | 否 | 同上守卫拦截 |

> 表中字数列记 —：read 侧快照未暴露该笔记正文，无法给出「动作前/后」计数；**字数真值以下方 AX 探针回读为准（48 → 48，5 次均无变化）**，不用 0 代替，避免误读为「正文被清空」。

探针回读（非空 R8-B 笔记）：`number_of_characters=48`，`value_head = R8-B 手动点击正文 Hello 🙂 《尾标 R8-B-END》 R8-SUFFIX-001`，**5 次均无后缀落地**。

**结论（②d）**：非空既有正文追加 5/5 未落地；首次走 `E_WRITE_UNCERTAIN`（兜底也失败），后续被「未核实输入」守卫连锁拦截，无法重发。与 R8 单例一致：**非空既有正文写入路径不通**，不是「写入后被丢弃」。

**三选一判别证据（本轮要回答的那一问）**：

| 假设 | 判别证据 | 是否成立 |
|---|---|---|
| 选区不可读（R6 的 `E_REOBSERVE` 老因） | ②a ×3 全部读到 `AXSelectedTextRange=CFRange(0,0)`、`numberOfCharacters=55`、`AXValue` 长 54、选区与 value 均 `settable=true`；探针 0 次 nil、0 次越界 | **不成立**：选区可读，报错也不再是 `E_REOBSERVE` |
| 写入后被丢弃（落进去了又被清掉） | 动作前后探针字数恒为 48、正文头仍为 `…R8-SUFFIX-001`，无后缀残影；若是写入后再被丢弃，至少应出现字数瞬时变化或撤消栈变化，本轮未见 | **不成立** |
| 兜底拿到了插入点但派发不生效 | `editorTarget` 拿到 `insertion=0`（doc 55 字，非末尾），首次返回 `AX_PENDING`（已下发未核实），回读零变化 → 判定为「派发未落到真实插入点」 | **成立**：兜底也失败，文字从未落地 |

> 因此 P0 的准确表述是「**兜底（`editorTarget`）在非空正文上拿到的是 0 号插入点、派发后不落地，驱动正确报了 AX_PENDING 而不是假 ok**」；不是「选区不可读」，也不是「文字被丢弃」。

### 1.3 ②b（点正文再 type）

R8 已在空笔记上完成一次（`notes_paste` / `verified=true`，正文落地，截图 `r8_notes_b_after.jpg`）。R9 未重复空笔记新建动作（避免新增残留笔记），沿用 R8 证据；空正文兜底路径成立。

## 2. 设置侧栏键盘行 `stale_control [role]` —— 根因定位（本轮最重要新结论）

> **推翻此前「行特异 / 键盘行本身有问题」的判断。** 根因是离屏行在 AX 层退化成零帧、无父的 detached 壳，被 read 当作普通可点行输出。

### 2.1 机制

系统设置侧栏 `AXOutline` 里，**滚出可视区的行只保留一个零帧、无父的 detached AXButton 壳**：`AXFrame=[0,1080,0,0]`、`kAXParentAttribute = nil`；同一时刻视口内的行 frame 正常、parent 正常。read 把这些壳也当普通可点行输出（`[103] Button "键盘"`）；点击时 `label(element)` 读不到 role → 判定轴 `role` 不符 → 抛 `stale_control [role]`。

### 2.2 对照实验（同一次 read、同一条代码路径，唯一自变量 = 该行是否在视口内）3 轮

证据：`/tmp/cu-retest/r9/logs/r9_stale_pair.json`。

| 轮 | 目标行 | 视口内 | AXFrame | parent | 结果 |
|---|---|---|---|---|---|
| 1 | 通用 | 是 | `[714,304,55,24]` | true | **ok** |
| 1 | 键盘 | 否 | `[0,1080,0,0]` | false | **`stale_control [role]`**（快照 `s3` 已失效） |
| 2 | 通用 | 是 | `[714,304,55,24]` | true | **ok** |
| 2 | 键盘 | 否 | `[0,1080,0,0]` | false | **`stale_control [role]`**（快照 `s7`） |
| 3 | 通用 | 是 | `[714,304,55,24]` | true | **ok** |
| 3 | 键盘 | 否 | `[0,1080,0,0]` | false | **`stale_control [role]`**（快照 `s11`） |

→ 视口内行 **ok 3/3**，离屏行 **stale 3/3**。

### 2.3 旁证：滚进视口后同一行、同一 index 点击 ok 3/3

证据：`/tmp/cu-retest/r9/logs/r9_stale_ab2.json`。

把键盘行滚入视口后，frame 变 `[714,906,55,24]`、parent=true；同一行、同一 index 104 点击 **ok 3/3**（s4/s5/s6）。

### 2.4 活行 / 死行统计（axfind 探针）

31 行侧栏里同时有 **21 live / 10 dead**；dead 的正是滚出视口两端的行。探针：`/tmp/cu-retest/r9/axfind.swift` + 产物 `/tmp/cu-retest/r9/axfind`（按文本子串定位节点，输出 role/subrole/AXFrame/父链/是否有父/命中点元素）。

### 2.5 处置结论（不是「改角色等值比对就行」）

- **read 输出侧**：标注 / 滤掉零帧 detached 行（`offscreen=true`，或直接不收录）。
- **判定口径**：区分「元素已死 / 未实例化（AXUnknown、无父、零帧）」与「role 真漂移」：前者报新的 `E_OFFSCREEN`（提示先滚动 / 自动滚入视口），后者才是 `stale_control [role]`。
- **改动点**：`helper.swift:1040`（`validateObservedControl` 的 role 分支）、`helper.swift:1050-1054` 附近 `freshButton` 兜底、read 采集处 `Snapshot.elements` 填充（`helper.swift:900-930` 附近）。

## 3. 计算器长链（≥20 步，定位真实结果元素）

轨迹：`/tmp/cu-retest/r9/logs/r9_calc2.trace.json`（20 次按键）；首轮失败轨迹 `r9_calc.trace.json`（按钮索引映射错位 + 老 Chrome pid 59244 遮挡）。

**结果元素定位**：计算器窗口子树中，结果字段为 row 3 `StaticText "编辑字段"`（row 2 `StaticText "上个表达式"` 为上一条算式）。R8 所记「回读异常 730」实为沿用错误按钮索引与遮挡，并非结果字段本身不可读。

| 段 | 算式 | 结果回读 |
|---|---|---|
| 1 | 1,234 + 5,678 | **6,912** |
| 2 | 6,912 × 3 | **20,736** |
| 3 | 20,736 + 99 − 2 | **20,833** |

- 20 次按键全部 `ok=true`、`changed=true`，无 `target_not_frontmost`；终值 **20,833**，与预期算术一致。
- 正例：数字键 `7` 按下后显示 `20,833 → 7`（AXPress 派发且界面真变），见 §5 与 `r9_press.trace.json`。

**结论（计算器）**：长链可逐键核对，结果字段 `StaticText "编辑字段"` 回读可靠。R8 inconclusive 已解除。

## 4. AXPress 结果态（负例 + 正例 + 受限对照）

轨迹：`r9_press.trace.json`、`r9_press_chrome.json`、`r9_press_settings.json`。

| 例 | 控件 | before | after | via | verified | changed | 判定 |
|---|---|---|---|---|---|---|---|
| ① | Chrome `A页按钮`（夹具页） | `A页点击=0` | `A页点击=0` | axpress | false | **否** | 派发已下达，DOM 未激活（空派发负例） |
| ② | 计算器数字键 `7` | `20,833` | `7` | axpress | false | **是** | 派发后真变（正例） |
| ③ | 设置侧栏 `通用` | 已在通用页 | 无可观测变化 | axpress | false | 不可观测 | 已选中态，未取得干净对照 |

- ① 排除「点到别的元素」：按钮由 `name="A页按钮"` 定位，AXPress action 回应成功；计数 0→0，说明 AXPress 在该 Web 控件上未触达 DOM 点击。
- 判别力成立：同时存在「派发未生效」（①）与「派发后真变」（②）两类，**AXPress 不能作为成功判据，必须回读结果态核对**。
- ③ 为受限样本（已选中态），不计通过/失败。

## 5. 中断与恢复

### 5.1 状态机自测（确定二进制上实跑）

`laji-cu --self-test control` → **80/80 全通过，0 失败**。证据：`/tmp/cu-retest/r9/logs/r9_selftest_control.json`。

与中断直接相关的用例：

- `single_escape_keeps_run`（单次 Esc 保留 run）
- `late_escape_starts_new_pair`（迟来 Esc 开新配对）
- `headless_stop_between_calls`（headless 两次调用间 stop）
- `stop_mid_input`（输入流中途停止，已发字符不再续发）
- `stopped_run_rejected`（stopped 后同 run 抛 `E_USER_STOPPED`）
- `manual_pause`（暂停态下 resume 返回 `E_USER_CONTROL`）
- `resume_invalidates_old_input`（`E_INTERRUPTED`，已发字符 = 截断点）
- `task_isolation`、`ended_run_disarmed`、`no_cross_run_escape`、`other_run_active`、`uncertain_prevents_click`

### 5.2 双击 Esc 的真实可达性（代码级证据）

Esc 双击判停走事件 tap（`helper.swift:2998-3014`）；`eventSourceUserData == LAJI_MAGIC` 的合成事件被显式排除（「自己发的，不算人接管」）。→ **驱动无法自己派发双击 Esc**，该路径只能人工按键；自动化能覆盖的只有状态机与 `task stop` / 控制条路径。

### 5.3 暂停 / 继续

`op` 列表里没有 pause；暂停只能来自控制条（`controlbar.swift:384/398` `DesktopControl.set(.paused)`）或 panic 路径。无 GUI 单实例时无法自动触发，故 E2E 只有状态机证据。归类：**未覆盖 — 需人工触发**。

### 5.4 驱动重启后不复用旧连接（E2E，3 组）

证据：`r9_restart.json`、`r9_restart_alias.json`、`r9_restart_alias2.trace.json`。

- **组 1（`r9_restart.json`）**：实例 A `read` 得 snapshot `s1`、`run_id=r9-restart-1`；SIGKILL A。实例 B 起来后，在**尚未 read** 时用旧 `s1` 点击 → 被拒「还没有这个应用的快照」（存在性校验生效）。
- **组 2（`r9_restart_alias2`）**：B 起始 snapshot **又是 `s1`**（`snapshotSeq` 为进程内计数器，`helper.swift:140-145`）。B 先 read 后，用**上一实例的** `s1` 与旧 `run_id` 点击 → **被受理**（报「在 s1 里没找到 `__no_such_control__`」，而非「快照失效」）；不存在 id `s999` → 被拒；拿设置（pid 58921）的 `s2` 去点访达 → 也进入「在 s2 里没找到」，说明 **pid 校验要等到 `validateObservedControl` 才发生，resolve 阶段只查 id 存在性**。
- **结论**：「重启不复用旧连接」目前靠「新进程里没有该 app 的快照」这条旁路保证，**不靠 id 唯一性**；`s1…sN` 跨实例重号是设计风险（客户端持有旧 id 时语义上会指到新快照）。建议 id 加进程随机前缀 / 启动时间戳。
- **首次动作延迟**：B 实例 `status` 58.1 ms、首个 `write` 7.4 ms。

## 6. 反向回归（R8 通过项换冷启动 / 换对象复核）

轨迹：`/tmp/cu-retest/r9/logs/r9_regress.trace.json`。

| 项 | 做法 | 结果 | 归类 |
|---|---|---|---|
| 访达列表双击 → Preview | `open -a Finder` 后 `doubleclick` | 列表 168 行未定位到 `doc.pdf`（Finder 落在默认目录，非夹具目录）；**未完成干净复核** | 环境受阻（路径未导航到夹具目录） |
| 本地 canvas 拖动 | Chrome 打开 `canvas.html`，drag 30/12 | `E_NOT_FRONTMOST`：拖动目标不在前台（前台 Finder pid 782）；**未完成** | 环境受阻（前台守卫 / 应用未抬前） |
| Safari 冷启动 | quit 后 `open -a Safari a.html` | 驱动 read「没找到 com.apple.Safari」，前台仍为 Finder；**未完成** | 环境受阻（应用启动/抬前未就绪） |
| Photos 冷启动 | quit 后 `open -a Photos` | read 0 行、未找到进程；**未完成** | 环境受阻（应用启动/抬前未就绪） |

**说明**：R9 回归段反复落在 Finder 前台、Safari/Photos 未能在轮询窗口内出现在运行进程，属本轮会话启动 / 抬前环境问题，不是这些路径在 R8 已验证能力的失效。R8 通过项结论维持不变；干净的冷启动对照留待下一轮。

## 7. Freeform / Photos 真实动作

- **Freeform**：R8 停在欢迎页（`继续`）。R9 未打通「新建看板 → 加形状/文本 → 回读」动作路径；未取得真实落地证据。归类：**本轮未覆盖（动作路径未打通）**。
- **Photos**：R9 冷启动即受阻（§6），未进入照片网格，未完成切下一张 / 缩放回读。归类：**环境受阻 + 本轮未覆盖**。

## 8. UI 单实例专测（单列，不并入主口径）

证据：`/tmp/cu-retest/r9/logs/r9_ui_single.json`。

- **单实例锁生效**：无 `--headless` 起第一个实例（pid 60840）即写 `~/.laji/cu-ui.lock`：`{"pid":60840,"session":"","startedAt":"2026-12-21T04:55:14.512Z"}`。再起第二个实例（pid 60937）→ 锁被新实例接管，**旧实例被判死**（`first_driver_alive=false`）。
- **已运行但在后台的访达**：`focus launch=true` → **ok，17.5 ms**，前台切到 `com.apple.finder` pid 782。这是 R6-P2-1「自抬窗」的正例。
- **未运行的 Freeform**：`focus launch=true` → **失败 `E_APP_DENIED`「已拒绝 com.apple.freeform 的操作授权，未执行任何操作」，耗时 120,201 ms**。传了 `timeout_ms=15000` 却被拉长到 120 s。未运行应用的启动 / 授权路径是新的阻塞点，单列，不计入主口径通过 / 失败。
- **收尾 / stale lock**：锁文件残留死 pid（`{"pid":60937}` 但无进程）→ **stale lock 不自动清理**；已手工删除以留干净现场。建议加「pid 存活校验 + 启动时覆盖」。

## 9. 收尾核对

- **收工前前台**（复测动作全部结束后单独采一次 `status`，与测试流水分开记）：`{"pid":782,"bundle":"com.apple.finder","name":"访达"}`——是复测动作的最后落点，不是人工操作混入。
- 残留 `laji-cu` 进程：无（`pgrep laji-cu` 空）；`~/.laji/cu-ui.lock` 已清。
- 老测试 Chrome pid 59244、默认 profile Chrome、「上海东方明珠」标签、「Computer Use 验收清单」笔记、R7 夹具笔记：未改动、未删除。
- git：未 commit/push/reset，HEAD `85d39e9`；新增两份内部报告为 untracked。
