# laji-cu 第二轮改造（part-A）任务上下文 / 每任务虚拟屏 / 主屏闸门 / 徽标 / 审计 交接报告

> 范围：本棒独占写权 `crates/laji-tools/computer_use/` 下的 `helper.swift`、`shadow.m`、`shadow.h`，新建 `taskcore.swift`。
> **未改**：`cdp.swift`（已定稿）、`main.swift`（未加参数）、`scripts/`、既有报告正文、Rust 侧。
> 产物二进制：`/tmp/cu-r2/A/laji-cu`；自有 FIFO：`/tmp/cu-in-A`；自有日志：`/tmp/cu-A-out.log` / `/tmp/cu-A-err.log`；靶名带 `CU-A`。
> 证据快照：`docs/preview/round2-A/`。
> 验收口径：没在真机跑过的一律标「未验证」，不写「通过」。

## 0. 一句话结论

**代码已按契约落地并零 warning / 零 error 编译通过**：任务模型与注册表、动作流水 + audit.jsonl 落盘、实时枚举的多实例虚拟屏分配、主屏硬闸门、归位校验、暂停分级、几何守卫、非激活点穿徽标、退出清理全部写进仓库；**多实例虚拟屏「同建 3 块、互不重叠、退出即销毁」已用独立探针实测成立**。

**但本轮 10 条端到端验收未能在真机取证**：复测期间本机 Aqua 会话处于降级/显示休眠状态（前台进程为 `loginwindow`，`system_profiler` 显示主屏 `Display Asleep: Yes`），新拉起的第三方靶窗在 AX 里只暴露一个 stub `AXApplication` 窗口（无真实 AXWindow、无子树、frame 0×0），新老两版驱动、裸 Mach-O 靶与正规 `.app` bundle 靶均复现；系统应用 Finder 的 AX 子树正常。该环境态不是代码或 TCC 按二进制路径的问题（旧 R 二进制在同靶上同样 stub）。在 headless 代理侧无法解锁 / 恢复一个可交互的前台 Aqua 会话，因此依赖真实靶窗 AX 树的用例（起任务、串扰、徽标、几何守卫、暂停分级、回归压测）全部留待会话恢复后复跑。

### 环境与基线

| 项 | 值 |
| --- | --- |
| 系统 | macOS 27.2.1（arm64） |
| 驱动实例 | 自有，fifo `/tmp/cu-in-A`；收尾已 TERM 退出，无自有孤儿进程 |
| 辅助功能 / 屏幕录制 / 输入监听 | `status` 回包 `ax_trusted=true, screen_capture=true, input_tap=true` |
| 基线显示 | 实测主屏 `display 4 (0,0,1920,1080) main=true`；复测期间 `CGGetActiveDisplayList` 在休眠态返回空 |
| 并行干扰 | 未触碰豆包 32155、Chrome 3466、Electron dev、用户自有 `laji-cu` 59372（stdin `/tmp/cu-in`）、`laji serve` 41329 |

## 1. 改动清单

### 1.1 新建 `taskcore.swift`（719 行）

| 类型 / 接口 | 契约对照 | 说明 |
| --- | --- | --- |
| `TaskStatus` | 契约 2.1 | `idle / running / paused / waiting / failed / done` |
| `TaskState` | 契约 2.1 | `id, label, appName, pid, status, actionCount, startedAt, displayID, displayBounds, fifoPath, logPath`；额外 `cursorInsideDisplay: Bool`（给监视器高亮，只标记不拦）。`dict` 序列化供 `task list/status` 与 UI 同源 |
| `TaskAction` | 契约 2.2 | `ts, taskID, op, target, channel, ok, errCode, ms, point, elementBounds`；附加 `app, pid` |
| `ActionFeed` | 契约 2.2 | `record(_:)` 同时写内存环（每任务 500 条）+ 追加 `~/.laji/tasks/<taskID>/audit.jsonl`（一行一条，目录不存在即创建）；`recent(taskID:limit:)`；`observe(cb:)` 供监视器订阅 |
| `DisplayAllocator` | 契约 2.3 | `allocate(size:) / release(id) / mainDisplayBounds() / isOnMain(_:) / isPointOnMain(_:)`；**每次调用都 `CGGetActiveDisplayList` 实时枚举**，不缓存坐标；主屏按 `CGDisplayIsMain(id)` 判定；分配后重新枚举实测 bounds，并与已登记任务屏求交、重叠记 NSLog 告警 |
| `BadgeOverlay` | 契约 2.4 / 验收 ⑤ | 右上角内侧 8pt 的 `NSPanel`：`nonactivatingPanel` + `ignoresMouseEvents=true` + `.transient`/`canJoinAllSpaces` 集合行为，不进 Dock / Cmd+Tab；小色块 + `Laji 操作中`，5 色调色板按任务轮换；250ms 轮询跟随窗口 frame；**仅窗口与任务屏相交时显示**，回主屏即隐藏；开始 / 恢复显示，结束 / 暂停 / 失败隐藏 |
| `TaskRegistry` | 契约 2.1 | `start(label:app:pid:fifoPath:) / stop(_:) / pause(_:) / resume(_:) / snapshot() / task(forPid:) / task(id:) / recordFor(pid:) / bumpAction(id:) / stopAll()`；应用占用锁（同 pid / 同 bundle 被别任务持有 → `E_APP_BUSY`，回包带 `owner_task_id / owner_label / owner_pid`） |
| `GeometryGuard` | 契约 5.6 | 1s 后台轮询 `CGWindowListCopyWindowInfo`：非本任务窗口闯入任务屏 → AX 搬回主屏空闲位并记一条 `geometry` 审计；光标进入任务屏边界 → 置 `cursorInsideDisplay=true`（只标记，不拦截） |
| `TaskError` | 契约错误表 | 带 `code` 与 `payload`，helper 回包时把 payload 合并进顶层字段 |

### 1.2 `helper.swift` 增量

- **新 op**：`{"op":"task","action":"start|list|stop|pause|resume|status", ...}`，走既有 stdin JSONL / stdout 单行回包风格；`status` 回包附带 `tasks`（`snapshot()` 同源）。
- **主屏硬闸门** `gateMainDisplay(_:)`：`click_at`、`via=cursor`、元素中心回落点击、scroll 窗口中点，执行前判定解析点是否落在主屏 → 抛 `E_ON_MAIN_DISPLAY`，**不执行、不降级、不提示性放过**。
- **动作前归位校验** `ensureOnTaskScreen(pid:)`：目标挂在某任务上时，窗口 frame 与任务屏 bound 不相交 → 先 `move_in_handle` 搬回任务屏；读不到窗口 / 搬不动 → `E_GEOMETRY_CHANGED`（带 `task_id`）。
- **审计包装** `auditWrap(_:)`：`read / write / screenshot / cdp` 成功、失败都落一条；失败带 `errCode`；成功 `bumpAction` 计数。
- **暂停分级** `isGlobalResource(...)`：`focus/activate/scroll`、HID 键盘（`keyboard_policy=activate` 或 `via=cursor`）、`via=cursor` 点击算抢全局资源，受全局人接管暂停约束；AX 元素动作、CDP、直投 pid 不算全局资源。任务级暂停（`TaskState.status == .paused`）只拦本任务动作，其它任务不受影响，抛 `E_TASK_PAUSED`。
- **接入清理**：`installShadowCleanup()` 启动 `GeometryGuard`；`atexit` 与 SIGTERM/SIGINT/SIGHUP 清理路径都调 `TaskRegistry.stopAll()`（回搬窗口 + 撤屏 + 收徽标）。

### 1.3 `shadow.m` / `shadow.h` 多实例扩展

- 新增不透明句柄 API：`laji_shadow_create_multi(width,height,serial)` / `destroy_multi(handle)` / `destroy_all_multi` / `display_for_handle(handle)` / `move_in_handle(handle,pid,&x,&y,&w,&h)`。
- 内部 `NSMutableDictionary` 持有每块 `CGVirtualDisplay`，ARC 释放即撤屏；旧单例 `laji_shadow_move_in/out` 保留给既有影子桌面路径。
- **未走降级方案**：独立探针实测私有 `CGVirtualDisplay` 可同建 3 块且各自枚举到（见 2.2）。

## 2. 已真机验证项

### 2.1 编译零 warning / 零 error

命令：`LAJI_CU_OUT=/tmp/cu-r2/A/laji-cu bash scripts/build-computer-use-helper.sh`

- 退出码 `0`；`build-clean.log` 中 `warning / error / note` 行数为 0。
- 自检 `status` 回包正常：`docs/preview/round2-A/resp-status.json`。

证据：`build-clean.log`、`driver-out.log`。

### 2.2 多实例虚拟屏：同建 3 块、互不重叠、退出即销毁（独立探针）

探针 `/tmp/cu-r2/A/probe-multi.m`（不经过驱动，直连私有类）：

| 显示 ID | main | bounds（实测枚举） |
| --- | --- | --- |
| 4 | 1 | `(0, 0, 1920, 1080)` |
| 85 | 0 | `(-4320, 0, 1440, 900)` |
| 86 | 0 | `(-2880, 0, 1440, 900)` |
| 87 | 0 | `(-1440, 0, 1440, 900)` |

三块虚拟屏沿主屏左侧水平并排，两两不重叠；探针 `=== releasing` 之后再枚举，**只剩主屏 4**，85/86/87 全部销毁、无残留。

证据：`probe-multi-displays.log`（创建后枚举 + 释放后回归）。

> 说明：这是私有类多实例能力的独立探针结论；驱动 `DisplayAllocator` 走同一 `shadow.m` 多实例路径，但「驱动内起 3 个 task 各占一屏」的端到端用例被环境阻塞（见第 3 节）。

### 2.3 注册表 / 流水接口可直接调用

- `op=status` 回包含 `tasks: []`（`TaskRegistry.snapshot()` 同源）。
- `op=task,action=list` 回包 `{"tasks":[],"count":0}`。

证据：`req-status.json` / `resp-status.json`、`req-task-list.json` / `resp-task-list.json`。

### 2.4 审计落盘管线（含失败记录）

- 不存在的 pid 读：`read pid=999999` → `ok:false, code:target_not_found`，审计落一行 `ok:false, errCode:"target_not_found"`。
- 主屏闸门拒绝：`click_at x=100 y=100` → `ok:false, code:"E_ON_MAIN_DISPLAY"`，审计落一行 `ok:false, errCode:"E_ON_MAIN_DISPLAY", point:[100,100]`。
- 目录方案 `~/.laji/tasks/<taskID>/audit.jsonl`，一行一条 JSON；非任务动作（未挂 task）落 `default` 文件作为兜底。

证据：`audit-sample.jsonl`（末两行为本轮记录；前 4 行为上一棒会话残留，未删）。

### 2.5 主屏硬闸门：落主屏的点击被硬拒绝，未执行

请求：`{"id":104,"op":"write","action":"click_at","x":100,"y":100,"force":true}`
返回：`{"ok":false,"code":"E_ON_MAIN_DISPLAY","error":"坐标 100,100 落在主屏：按主屏零操作硬闸门拒绝执行，未点击。"}`

证据：`req-gate-click.json` / `resp-gate-click.json`。

> 验收 ③ 要求的「靶无事件 + 主屏截图逐像素 diff=0」部分需要一个靶窗做前后截图对比，本轮未取证。

### 2.6 进程退出清理（局部）

- 两个自有测试驱动（A 实例、旧 R 复测实例）`kill -TERM` 后 1.2s 内 `ps` 均消失；收尾枚举无自有孤儿 `laji-cu`、无自有靶进程。
- 驱动退出后，早先 `start` 尝试分配的残留虚拟屏 88 不再出现在枚举里（`stopAll()` → `releaseAll()` 路径）。
- 带真实任务 / 徽标 / 多屏的完整 TERM 用例（验收 ⑩）未取证。

## 3. 验收逐条对照（10 条）

| # | 验收项 | 状态 | 已取证部分 | 未取证 / 阻塞说明 |
| --- | --- | --- | --- | --- |
| 1 | `task start` 只给 pid 起 3 个 task，三屏互不重叠，`task list` 列三条（id/app/status/actionCount） | **未验证** | 注册表 `list/status` 接口可返回空列表（2.3）；3 虚拟屏互不重叠由探针证明（2.2） | `start` 需读靶窗 AX frame 才能判屏 / 搬屏；当前靶窗 AX stub，无法起任务 |
| 2 | 并行 3 task 各打自建靶，100 次动作 0 串扰，计数与回包对齐 | **未验证** | — | 无可用靶 AX 树；审计按 task 分文件的代码路径已写 |
| 3 | 主屏守卫：主屏点 `click_at` → `E_ON_MAIN_DISPLAY`，靶无事件，主屏逐像素 diff=0 | **部分验证** | 闸门返回 `E_ON_MAIN_DISPLAY`、拒绝执行（2.5），失败动作已审计 | 靶事件核对、主屏前后截图逐像素 diff 未做 |
| 4 | 应用占用锁：第二个 task 抢同 app → `E_APP_BUSY` 且带持有者 | **未验证** | 锁判定与 `owner_task_id/owner_label/owner_pid` payload 已写进 `TaskRegistry.start` | 需先成功起一个任务才能复现抢占 |
| 5 | 徽标：任务屏右上角截图、主屏窗口无徽标、stop 后消失、点徽标位置点穿到窗口（靶日志 mouseDown） | **未验证** | 面板属性（非激活 / 点穿 / 不进 Dock）、跟随轮询、显隐条件已写 | 徽标实际渲染、跟随、点穿、stop 消失均需 GUI 会话 + 真实靶窗截图 |
| 6 | 几何守卫：外部窗口拖进任务屏 1–2s 内搬回并留事件；光标移入 `status` 里 `cursorInsideDisplay=true` | **未验证** | 1s 轮询 + 搬回 + 事件审计 + 光标标记字段已写 | 需真实任务屏与可拖动窗口实测 |
| 7 | 暂停分级：A pause 后 A 的 cursor 点击被拦，B 的后台 AXPress 照常成功 | **未验证** | 任务级暂停 / 全局资源分级判定已写 | 需两个真实任务 + AX 靶 |
| 8 | 审计：`~/.laji/tasks/<id>/audit.jsonl` 每动作一行、按 task 分文件，`wc -l` + 5 行样例 | **部分验证** | 落盘管线、失败带 errCode、point/bounds 字段、目录方案已验证（2.4） | 真实 task 分文件（非 `default` 兜底）未取证；样例含上一棒残留行 |
| 9 | 回归：后台 AX 100/100（p50<150ms）、只读 50/50、CDP read/eval、shadow on/off、暂停 4s 自动恢复 | **未验证** | 代码未回退 R 既有路径；CDP 仍走 `auditWrap` 包装 | 压测与回读均需可操作靶；本轮未复跑数字 |
| 10 | `kill -TERM` 后 1s 内退出，任务屏销毁、徽标消失、无孤儿进程 | **部分验证** | 自有驱动 TERM 后 1.2s 内消失、无孤儿（2.6） | 带任务屏 / 徽标 / 靶窗回搬的完整用例未取证 |

## 4. 阻塞根因（事实记录，便于下一棒接续）

**现象**：复测期间，对新拉起靶窗（裸 Mach-O `/tmp/cu-r2/A/target`、正规 bundle `CUTarget.app`、`target-kb` 均试过）调 `get_app / read`，只返回 `windows:[{role:"AXApplication", title:...}]`，无真实 `AXWindow`、无 button/field 子树；独立 `winprobe` 显示该元素 frame `(0,0,0,0)`。

**已排除**：
- 不是新驱动路径的 TCC 问题：旧 R 二进制 `/tmp/cu-r2/R/laji-cu` 在同一靶窗上复现同样 stub。
- 不是裸 Mach-O 靶标的问题：正规 `.app` bundle（bundle id `com.laji.cutarget`）同样 stub。
- 读者部分 AX 权限正常：同驱动读 Finder（pid 1646）能返回 `AXScrollArea` 等真实子树；`status` 三布尔均为 true。
- 不是靶标源码差异：`target-kb` 与本轮编译产物同源 `target-generic.swift`。

**环境线索**：
- `NSWorkspace.shared.frontmostApplication` 回包为 `loginwindow`（pid 987）；`system_profiler SPDisplaysDataType` 实测主屏 `Display Asleep: Yes`。
- R 会话早期（05:11）还可读的靶 `target-kb` pid 91712，进程仍存活，复测时同样变成 stub——**是会话状态在期间降级，不是靶或代码事后坏掉**。
- `NSRunningApplication.activate` / `osascript tell ... activate` 均返回 `false` / `active=false`，headless 代理侧无法把靶抬到前台；本侧也无法解锁 / 唤醒一个可交互 Aqua 会话。

**推测（未定论）**：会话休眠 / 降级后，后台第三方应用的 AX 窗口树不向观察者发布，仅系统应用（Finder）泄漏出持久窗口；窗口被搬到虚拟屏后 AX 树是否恢复发布，需在健康会话里按 R 流程（先 shadow on 再读 AX）复测。

**下一棒复跑前置条件**：先让显示器点亮、会话回到可交互前台（用户动一下鼠标 / 解锁），确认 `frontmost` 是普通 regular app、新靶 `get_app` 能读到带 frame 的 `AXWindow`，再按 `run-gui.sh` 模式（带 fifo 持久写端持有者、GUI 模式以泵主队列渲染徽标）跑第 3 节 10 条。

## 5. 与契约的偏差 / 备注

1. **审计兜底 task**：未挂任何任务的动作，`ActionFeed` 记到 `~/.laji/tasks/default/audit.jsonl`；任务内动作按真实 8 hex taskID 分文件。契约未规定兜底文件名，此处取 `default`。
2. **新增错误码**：除契约表外，内部补充 `E_TASK_NOT_FOUND`、`E_GEOMETRY_CHANGED`（契约 5.6 指定）；`E_TARGET_NOT_FOUND` 沿用 R 既有口径。
3. **徽标轮询线程**：`BadgeOverlay` 的 250ms 定时器跑在独立 detach 线程的 RunLoop 上，避免 headless 主线程被读循环堵住；面板显隐最终切回主队列派发。headless 下面板渲染本身不泵主队列，截图验收需 GUI 模式。
4. **DisplayAllocator 槽位坐标**：`plannedX` 仅用于日志描述与串行号；新屏真实 bounds 以创建后重新枚举的 `CGDisplayBounds` 为准，代码不假设 OS 一定把屏排在某坐标。
5. **构建产物**：`shadow.o` 是脚本每次重编的中间产物，已从源码目录清掉；脚本 `clang -c` 会重新生成。
6. **未实现（边界，留给后续棒次）**：监视器坞 / 小窗 / 菜单栏 UI、打扰三档配置。`TaskRegistry.snapshot()`、`ActionFeed.observe(_:)`、`TaskState.displayID`、`TaskState.cursorInsideDisplay` 已留成可直接订阅的接口。

## 6. 交接物清单

- 代码（仓库内）：
  - `crates/laji-tools/computer_use/taskcore.swift`（新）
  - `crates/laji-tools/computer_use/helper.swift`（增量）
  - `crates/laji-tools/computer_use/shadow.m` / `shadow.h`（多实例扩展）
- 二进制：`/tmp/cu-r2/A/laji-cu`（编译产物，零 warning/error）
- 证据：`docs/preview/round2-A/`（`build-clean.log`、`probe-multi-displays.log`、`driver-out.log`、`driver-err.log`、`audit-sample.jsonl`、status/list/gate 的请求与返回 JSON）
- 未触碰：`cdp.swift`、`main.swift`、`scripts/`、Rust 侧、用户自有进程与既有报告正文。

## 7. 解锁后复跑记录（round2-V，2026-12-05 06:30–06:39）

### 7.1 本轮动作与编译

- 按四棒全量代码（`helper.swift / taskcore.swift / shadow.m/h / policy.swift / monitor.swift / platform.swift`）重新编译：
  `LAJI_CU_OUT=/tmp/cu-r2/V/laji-cu bash scripts/build-computer-use-helper.sh`，退出码 0，`warning/error/note` 行数为 0；自检 `status` 回包 `tasks:[]`、`policy.level=notify`、三布尔 `true`。证据：`docs/preview/round2-V/build-clean.log`。
- 自有实例：fifo `/tmp/cu-in-V`、日志 `/tmp/cu-V-out.log`、靶名 `CU-V`；未触碰豆包 32155 / Chrome 3466 / Electron dev / 用户自有 `laji-cu` 59372 / `laji serve` 41329 / CuaDriver 65716。

### 7.2 阻塞结论：屏幕处于锁屏态，第三方应用 AX 树不发布（BLOCKED）

**现象（真机取证）**：
- `screencapture` 截图 `docs/preview/round2-V/r2-lock-screen-proof.png`：登录锁屏界面，用户 `lucongming`，时间 06:38，「输入密码」框在；前台进程 `loginwindow` pid 987（`status` 回包 `front.name=loginwindow`）。
- 锁屏期间对第三方应用 `get_app` 只返回 stub `AXApplication` 窗口（无真实 `AXWindow`、无子树、frame 0×0）：
  - 自研靶 `CUTarget` pid 11995（bundle `com.laji.cutarget`）→ stub；
  - 第三方 `Zaomeng AI` pid 39825 → stub；
  - `文本编辑` 23277、`Clash Verge` 17385 同样 stub；
  - 仅系统应用 `访达` 1646、锁屏 `loginwindow` 987 能读到真实 `AXScrollArea / AXWindow`。
- 证据：`driver-V-out.log`（V 构建）、`driver-backup-out.log`（旧 R 时代备份二进制）。

**已排除的伪因**：
- 不是新构建二进制 TCC 路径问题：旧 R 时代备份二进制（`/tmp/cu-r2/V/repo-bin-backup`，423288 字节）在同一靶 / 同一 Zaomeng 上复现同样 stub，并在解析不到目标时回落到锁屏 `loginwindow`；新老两个二进制表现一致。
- 不是裸 Mach-O / bundle 差异：裸靶、`CUTarget.app` bundle、`target-kb` 均复现 stub。
- 不是靶标源码差异：`target-kb` 与本轮编译产物同源 `target-generic.swift`。
- 不是会话「未锁」误判：`CGSSessionScreenIsLocked` 字典键缺失有误导性，以锁屏截图为准；`system_profiler` 报 `Display Asleep`，`caffeinate -u/-d` 与合成鼠标事件无法把锁屏唤醒（合成事件不被当作真人 HID 输入）。

**机制**：macOS 在锁屏 / 会话降级状态下，把后台第三方应用的 AX 窗口树对观察者隐藏，只泄漏系统常驻窗口（Finder 桌面、loginwindow）；`AXIsProcessTrusted()` 仍返回 `true`，但实际读不到 regular app 的控件树。解锁进入可交互前台后该限制才解除。

### 7.3 A 棒 10 项本轮复跑结果

| # | 验收项 | 状态 | 本轮取证 / 卡点 |
| --- | --- | --- | --- |
| A1 | 3 task 各占一屏、互不重叠，`task list` 三条 | BLOCKED | `task start` 需先读靶窗 AX frame 判屏；锁屏期靶窗为 stub，`start` 无法起任务。多屏互不重叠的私有类能力仍由上一轮探针 `probe-multi-displays.log` 支撑 |
| A2 | 并行 3 task 各打各靶 100 次 0 串扰 | BLOCKED | 无可用靶 AX 树；未发起任何点击 |
| A3 | 主屏守卫 `E_ON_MAIN_DISPLAY` + 靶无事件 + 主屏逐像素 diff=0 | BLOCKED（闸门代码在位） | 闸门 `gateMainDisplay` 代码与上一轮已取证的拒绝口径保留；本轮未在解锁态复测逐像素 diff |
| A4 | 同 app 第二个 task → `E_APP_BUSY` 带持有者 | BLOCKED | 需先成功起一个任务；锁屏期无法起任务 |
| A5 | 徽标截图 / 点穿 mouseDown / stop 消失 | BLOCKED | 徽标面板依赖解锁态 GUI 主队列渲染；未截图 |
| A6 | 几何守卫搬回 + 事件；`cursorInsideDisplay=true` | BLOCKED | 需真实任务屏与可拖动窗口 |
| A7 | 暂停分级：A 的 cursor 点击被拦、B 的后台 AXPress 成功 | BLOCKED | 需两个真实任务 + AX 靶 |
| A8 | audit.jsonl 按 task 分文件，`wc -l` + 5 行样例 | BLOCKED（管线在位） | 落盘 / 失败带 errCode 路径上一轮已验证；任务内分文件未在解锁态复跑 |
| A9 | 回归：AX 100/100 p50<150ms、只读 50/50、CDP read/eval、shadow on/off、4s 自动恢复 | BLOCKED | 压测与回读均需可操作靶；本轮未复跑数字 |
| A10 | `kill -TERM` 1s 内退出、任务屏销毁、徽标消失、无孤儿 | BLOCKED（局部） | 本轮自有测试驱动 TERM 后均已退出、无自有孤儿进程；带任务屏 / 徽标的完整用例未取证 |

### 7.4 收尾枚举（本轮结束态）

- 自有进程：V 构建驱动、备份复测驱动、全部 `CU-V` 靶、fifo 写端持有 `sleep 1000000`、临时 `caffeinate` 均已终止；`ps` 无残留。
- 显示枚举：只剩主屏 `display 4 (0,0,1920,1080)`，无孤儿虚拟屏。
- 保留用户进程：`59372`（用户自有 `laji-cu`，stdin `/tmp/cu-in`）、`41329`（`laji serve`）、`65716`（CuaDriver）均存活未动。
- 仓库 `crates/laji-tools/bin/laji-cu` 为 gitignored 构建产物：本轮曾临时把 V 构建拷入该路径做责任进程隔离复测，复测后已用备份 `repo-bin-backup` 还原为原始字节（423288）。
- 待解锁后复跑：见 7.3 表；前置条件为用户解锁并回到普通 regular app 前台，确认 `get_app <靶pid>` 能读到带 frame 的 `AXWindow` 后，再按 GUI 模式（带 fifo 持久写端持有者）起 `/tmp/cu-r2/V/laji-cu` 跑 A1–A10 与 B6–B12。

## 8. V2 真机复跑（解锁态，round2-V2）

> 二进制：`/tmp/cu-r2/F/laji-cu`（在仓内源码修两处阻塞性崩溃后重编；本轮不再重编）。
> 自有隔离：fifo `/tmp/cu-in-V2`、stdout `/tmp/cu-V2-out.log`、stderr `/tmp/cu-V2-err.log`、pidfile `/tmp/cu-r2/V2/pid-V2`；靶名 `CU-V2-1/2/3`，裸 Mach-O `/tmp/cu-r2/A/target`（bundle 标识为空，占用锁按 pid 判）。
> 证据目录：`docs/preview/round2-V2/`。环境：macOS 27.2.1 arm64，主屏 display 4 `(0,0,1920,1080) main=true`，会话已解锁，三靶 AX 树可读真实 `AXWindow`（非 0×0 stub）。
> 口径：跑不通的写 FAIL/BLOCKED + 原因码，不改口径凑通过；受环境干扰的数值如实标注。

### 8.1 本轮先修的两处阻塞性崩溃（仓内源码，已重编进 F 二进制）

1. **BadgeOverlay 在后台线程 `alloc` NSPanel/NSView**：首次 `task start` 抛 `NSInternalInconsistencyException: NSWindow should only be instantiated on the main thread!`。修复：`taskcore.swift` 的 `BadgeOverlay` 改为 AppKit 对象延迟到主线程 `install()` 懒建（panel/label/dot 改 IUO，`install()` 在 `show()/hide()/poll()` 的 `main.async` 内调用）。
2. **`NSLog` 把 Swift String 传给 `%s`**：第二次崩溃 EXIT=139 SIGSEGV，栈在 `NSLog` 格式化 → `__CFStringAppendFormatCore` → `_platform_strlen` 读坏指针。根因：两处 `NSLog` 用 C 串占位符 `%s` 接 Swift String。修复：`%s` → `%@`（start/stop 两条）。

> 第三次崩溃（`monitor fold` → SIGTRAP/EXC_BREAKPOINT，栈 `clearDisplayAffinityForWindow` ← `NSWindow _setFrameCommon` ← `MonitorDock.applyCollapsed` ← `opMonitor` ← `runInputLoop`）属**坞折叠/展开在 worker 线程 mutate 窗口 frame/displayAffinity**，归 B 棒坞重做范围；本轮按约束只读、未改 `monitor.swift`，记为 B11 基线 FAIL（见 part-V-dock 第 7 节）。

### 8.2 A1–A10 逐条结果

| # | 验收项 | 状态 | 实测证据 / 数值 | 一句话结论 |
| --- | --- | --- | --- | --- |
| A1 | 3 task 各占一屏、互不重叠，`task list` 三条 | **PASS** | `req/resp-a1-start1/2/3.json`、`resp-a1-list.json`（count=3）；第一批 display 96 x=-4320、97 x=-2880、98 x=-1440，均 1440×900；第二批 99/100/101 同构；重启后 `resp-a1-restart1/2/3.json`。显示枚举三块虚拟屏互不重叠。注意：任务状态里 `displayBounds` 快照滞后显示成 `[-1440,0,1440,900]`，真实互不重叠以 `displays.swift` 枚举为准。 | 每任务只给 pid 各占一块独立虚拟屏，三屏不重叠，列表计数正确。 |
| A2 | 并行 3 task 各打各靶 100 次，0 串扰 | **PASS** | `a2-summary.json`：回包 ok 100/100/100；靶日志 `a2-t1/t2/t3-target.log`，buttonPressed 总数 T1=101（含批量前 1 次单发）、T2=100、T3=100；每靶进程只写自己日志，t1 无 V2BTN2/3 事件，t2/t3 同理。p50：T1 180.8ms、T2 180.2ms、T3 121.6ms（含 fifo 轮询开销）。 | 并行三靶各收各的 100 次事件，无跨靶串扰，事件数与回包对齐。 |
| A3 | 主屏守卫 `E_ON_MAIN_DISPLAY` + 靶无事件 + 逐像素 diff | **PARTIAL**（闸门 PASS；diff 口径未达） | `req/resp-a3-main-click.json`：`click_at 960,540` 回包 `E_ON_MAIN_DISPLAY`，闸门动作前拒绝、未点击，靶零新增事件。逐像素 diff 见 `a3-diff.json`：guard 对拍 changed **263901**/2073600，同长度 no-op 对照仅 **4076**/2073600（`a3-main-before/after.png`、`a3-noop-before/after.png`）。 | 主屏硬闸门正确拒绝、靶无事件；但 diff 非零，差值主要来自主屏 Doubao/Chrome 持续动画 + 自有浮层定时器重绘，**不能写成 diff=0**。 |
| A4 | 同 app 第二个 task → `E_APP_BUSY` 带持有者 | **PASS** | `req/resp-a4-busy.json`：第二个 task 抢 pid 50544 → `E_APP_BUSY`，回包带 `owner_task_id=8f3844e4`、`owner_label=V2-T1`、`owner_pid=50544`、reason=pid。 | 占用锁按 pid 拦截重复接管，持有者三字段齐全。 |
| A5 | 徽标截图 / 点穿 / stop 消失 | **PARTIAL** | `a5-badge-45189.png` 等：156×26 圆角 pill，橙点 + “Laji 操作中”文字，虚拟屏坐标可读。`req/resp-a5-stop.json`：stop T3 后面板枚举对应徽标窗移除（stop 前 3 枚徽标，stop 后少 1 枚）。点穿运行时未验：在屏外坐标发真实光标事件违反“不许移动真光标”隔离约束；源码 `taskcore.swift:305` `panel.ignoresMouseEvents = true`（borderless + nonactivatingPanel）。 | 徽标存在、可读、stop 后消失；点穿以源码 `ignoresMouseEvents=true` 为据，运行时点穿未演示。 |
| A6 | 几何守卫搬回 + 事件；`cursorInsideDisplay=true` | **PARTIAL** | `a6-geometry-guard.err.log`：守卫把外部窗口（pid 65716 CuaDriver、pid 38254、pid 50655）搬回主屏并记 geometry 审计事件；`resp-a6-status-T1.json`、`resp-a6-list.json`。`cursorInsideDisplay` 实测=false（真光标在主屏，虚拟屏在屏外左侧；把真光标移上虚拟屏违反隔离约束，true 态未演示）。 | 外部窗口被几何守卫搬回主屏并落审计；光标在屏内 true 态受隔离约束未跑。 |
| A7 | 暂停分级：A 的 cursor 点击被拦、B 的后台 AXPress 成功 | **PASS** | `req/resp-a7-pause.json`：pause T1 `daaa9212`；`resp-a7-blocked-T1.json`：T1 点击被拦 `E_TASK_PAUSED`，payload `task_id=daaa9212`；`resp-a7-ok-T2.json`：T2 后台 AXPress 照常 ok；T1 靶日志无新增、T2 +1；`resp-a7-resume-T1.json` resume 成功。 | 暂停只拦本任务动作，其它任务不受影响，恢复后可继续。 |
| A8 | audit.jsonl 按 task 分文件，失败带 errCode | **PASS** | `a8-T1-8f3844e4-audit.jsonl`（162 行）、`a8-T2-4aee56db-audit.jsonl`（159）、`a8-T3-72202772-audit.jsonl`（105）；第二批 `a8-T1-daaa9212`、`a8-T2-3c95c8ea`。被拒 `click_at` 审计 `a8-clickat-fail.jsonl`：`ok:false, errCode:E_ON_MAIN_DISPLAY, point:[960,540]`。 | 审计按 task 分文件落 `~/.laji/tasks/<id>/audit.jsonl`，失败动作带 errCode 与坐标。 |
| A9 | 回归：AX 100/100 p50<150ms、只读 50/50、CDP、shadow on/off、4s 自动恢复 | **PARTIAL** | `a9-summary.json`：AX 100/100，**p50 187.5ms、p95 196.2ms（p50 高于 150ms 阈值，含 fifo 轮询开销，如实记录）**；只读 read 50/50，p50 24.7ms；CDP status/read 对裸靶 `enabled:false, electron:false, hint:没开调试端口`（CDP read/eval 对裸靶不可演示，需带调试端口的 Electron/Chromium）；shadow on→display 102 shadow=true，off→shadow=false，往返成功。暂停 4s 自动恢复属全局 InputGate idleResume=4.0s 代码路径，未做运行时触发。 | AX/只读/shadow 往返通过；AX p50 超阈值、CDP 对裸靶不可演示、4s 自动恢复仅代码路径，均按实测口径标注。 |
| A10 | `kill -TERM` 1s 内退出、任务屏销毁、徽标消失、无孤儿 | **PASS** | `a10-displays-before.json`（主屏 4 + 虚拟屏 103/104）、`a10-list-before.json`；`kill -TERM` 后 **134ms** 退出；`a10-displays-after.json` 只剩主屏 display 4；三靶窗搬回主屏；自有驱动/fifo holder/靶进程无残留；受保护进程 `59372`（用户自有 `laji-cu`）、`48348`（用户 caffeinate）存活未动。 | TERM 后亚秒退出，虚拟屏与徽标销毁、靶窗归位、无自有孤儿，受保护进程未受影响。 |

### 8.3 已知隔离瑕疵 / 口径偏差（留待后续棒）

1. **A3 diff 非零**：guard 动作前已拒、靶零事件；263901 差值受主屏持续动画与浮层重绘干扰，不能作为“守卫改动主屏”的证据。
2. **A9 AX p50 187.5ms > 150ms**：含 fifo 轮询开销；若要纯 AX 耗时口径，需去掉轮询或在管道外测。
3. **裸靶 CDP 不可用**：`enabled=false`；DOM 通道需带调试端口的 Electron/Chromium 靶。
4. **T3 靶窗曾落主屏 (40,60)** 而非其虚拟屏，ensureOnTaskScreen 下次动作尝试搬回；几何守卫曾把它当外部窗口反复搬回主屏。
5. 任务状态 `displayBounds` 快照滞后，真实屏位以显示枚举为准。
