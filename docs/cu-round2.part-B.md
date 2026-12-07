# cu-round2 part-B：打扰策略三档 + 任务监视器坞（MonitorDock）

> 棒次：B 棒。基线：part-A（`TaskRegistry / ActionFeed / BadgeOverlay / GeometryGuard / TaskError` 已落地）、part-C（影子桌面多实例）、part-R（驱动协议）。
> 写权：新建 `monitor.swift`、`policy.swift`；改 `main.swift`。**未改** `helper.swift`、`taskcore.swift`、`cdp.swift`、`shadow.m/h`。
> 编译产物：`/tmp/cu-r2/B/laji-cu`；实例隔离：fifo `/tmp/cu-in-B`、日志 `/tmp/cu-B-out.log`。
> 现场：本机锁屏（`CGSSessionScreenIsLocked=1`，前台 loginwindow / 豆包 / Chrome 轮替），所有依赖肉眼的项整理进 `docs/preview/round2-B/verify.sh visual`，标 **待解锁复跑**。

## 1. 改动清单

| 文件 | 状态 | 内容 |
| --- | --- | --- |
| `crates/laji-tools/computer_use/policy.swift` | 新建 | 三档枚举、配置读写 / env 覆盖、档位门控、`PolicyGate` 包装层、UI 单实例锁 |
| `crates/laji-tools/computer_use/monitor.swift` | 新建 | 布局分档数学、`CellView`（整屏截图 + 状态点 + 归属 + 图标 + 涟漪 + HUD）、`ObservationPanel`（720×480 观测面板）、`MonitorDock`（单坞 / 拖拽 / 吸边 / 折叠圆钮）、`MonitorMenu`（任务列表 + 档位勾选）、`DockLoadTest`（CPU 自测驱动） |
| `crates/laji-tools/computer_use/main.swift` | 改 | 参数解析、UI/headless 分支、UI 互斥降级、pidfile / session、内置自测入口 |
| `docs/preview/round2-B/` | 新建 | 编译 / 自测 / 互斥日志、`verify.sh`、`mutex-test.sh` |

未触碰：用户自有 `laji-cu` 59372、豆包 32155、Chrome 3466、Electron dev（9333）。

## 2. 接口（类型名 / 字段 / 错误码沿用契约，未另起）

### 2.1 `policy.swift`

```swift
enum DisturbLevel: String { case none, notify, allow }   // 默认 .notify；非法值回落
```

- `FocusPolicy.shared`
  - `level: DisturbLevel`；门控属性 `canActivate` / `canMoveCursor` / `canShowPanel` / `canShowDock` / `canShowBadge`
  - `reload() -> [String:Any]`：读 `~/.laji/cu.json`，`LAJI_CU_DISTURB` 覆盖文件；非法值回落默认；返回诊断（resolved / source / fileRaw / envRaw / invalid）
  - `setLevel(_:persist:)`：菜单勾选即时生效（改内存 + 原子落盘，不重启）
  - `observe(_:) -> UUID`：菜单 / 坞 / 徽标订阅档位变化
- `PolicyConfig`：`defaultURL()`（`~/.laji/cu.json`）、`readLevel(at:)`、`write(level:at:)`（临时文件 + rename 原子写）
- `PolicyGate.check(action:via:keyboardPolicy:)`：纯判定；`focus/activate/keyboard_policy=activate` 需 `canActivate`，`via=cursor` 需 `canMoveCursor`，不满足抛 `TaskError(code: "E_FOCUS_REQUIRED", …)`
- `UIInstanceLock.claim(lockURL:ownPid:session:) -> Claim` / `release(lockURL:ownPid:)`：锁文件 `~/.laji/cu-ui.lock` 存 pid / session / startedAt；第二个 UI 请求返回 `active:false, degraded:true`，不写锁、不顶掉已有实例；退出只释放自己持有的锁。

### 2.2 `monitor.swift`

- `DockLayout.plan(count:) -> Plan`：纯函数，分档 1（1×1，360×240）、2–4（2×2，360×240）、5–9（3×3，200×125）、>9（3×3 留优先级格，其余胶囊栏）。
- `MonitorDock.shared`：`start() / stop() / refresh() / focusTask(id:) / toggleCollapse()`；单 `NSPanel`，`nonactivatingPanel`、`.floating`、`canJoinAllSpaces + transient`、不进 Dock / Cmd+Tab；定位主屏右下角 16pt；可拖拽、松手吸左右边；可折叠 48pt 圆钮（汇总状态点：失败 > 等待 > 暂停 > 运行 > 完成 > 空闲）。
- `CellView`：整屏截图（SCKit 按 `SCDisplay` 过滤，非窗口镜像）；状态点 / `task-3 · Safari` 归属 / app 图标 / agent 涟漪（`ActionFeed.point` 按 `displayBounds` 映射格内坐标）/ 一行 HUD（`click AXButton "CLICK ME" · ok · 110ms`，失败变红 + errCode）。LOD：聚焦 1/16s、普通 1/3s、空闲 >30s 2s；48×30 缩略哈希一致则跳过重绘。
- `ObservationPanel`：720×480；最近 50 条动作（时间 / 动作 / 目标 / 通道 / 耗时 / 结果 / 原因，与 `audit.jsonl` 同源，走 `ActionFeed.recent(taskID:limit:50)`）+「暂停本任务」+ 只读 / 接管分段（接管仅在 `canActivate` 可选；注入路由是留接口，见 §6）。
- `MonitorMenu.shared.install()`：独立状态项；任务列表（`task-3 · Safari · 运行 · 42 动作`，点击开坞并聚焦该格）、三档勾选（即时生效）、打开坞、退出。列表与 `task list` 同读 `TaskRegistry.snapshot()`。

### 2.3 CLI（`main.swift`）

| 参数 | 说明 |
| --- | --- |
| `--headless` | 不建菜单栏 / 坞；不碰 UI 锁文件 |
| `--ui=1\|0` | 显式开 / 关 UI；环境 `LAJI_CU_UI=0` 仍关 |
| `--pidfile <path>` | 写本实例 pid |
| `--session <id>` | 会话 id（写锁文件 / 日志排查） |
| `--self-test layout\|policy\|cpu\|headless` | 内置自测，跑完即退 |

## 3. 验收 1–5（不依赖肉眼，本轮已跑，真实输出见 `docs/preview/round2-B/`）

### 3.1 编译零 warning / 零 error

`LAJI_CU_OUT=/tmp/cu-r2/B/laji-cu bash scripts/build-computer-use-helper.sh`：exit 0，`warning:` 0 行、`error:` 0 行。日志：`build-clean.log`。

### 3.2 headless 下 `status` 正常且不建菜单栏

- 真实 headless 实例（`--headless`，fifo `/tmp/cu-in-B`）发 `status`：`{"ok":true, …}`，日志 `resp-headless-status.json`。
- `--self-test headless`：`windows=0`、`menu_installed=false`、`dock_started=false`（`selftest-headless.json`）。headless 分支不调用 `MonitorMenu.install()` / `MonitorDock.start()` / `Indicator.start()`，也不碰锁文件。

### 3.3 配置层三轮（`selftest-policy.json`）

| 轮 | 输入 | resolved | source | invalid | 结论 |
| --- | --- | --- | --- | --- | --- |
| 1 | 文件不存在、无 env | `notify` | `default` | false | 回落默认档 |
| 2 | 文件 `none`，env `allow` | `allow` | `env` | false | env 覆盖文件 |
| 3 | 文件 `zzz`，env `bogus` | `notify` | `default` | true | 非法值回落默认 |
| 4 | `setLevel(.allow)` 落盘后新实例读回 | `allow` | `file` | false | 持久化往返一致 |

自测使用临时配置路径，未污染真实 `~/.laji/cu.json`（当前不存在，符合预期）。

### 3.4 布局数学（`selftest-layout.json`）

| 任务数 | 列×行 | 单格 | 坞尺寸 | 格数 |
| --- | --- | --- | --- | --- |
| 1 | 1×1 | 360×240 | 384×264 | 1 |
| 2 | 2×2 | 360×240 | 752×512 | 2 |
| 4 | 2×2 | 360×240 | 752×512 | 4 |
| 5 | 3×3 | 200×125 | 640×415 | 5 |
| 9 | 3×3 | 200×125 | 640×415 | 9 |
| 12 | 3×3 | 200×125 | 640×415 | 9（其余进胶囊栏） |

### 3.5 帧率 / CPU（`selftest-cpu.json`）

假数据源 4 格跑 30s（合成位图 + 移动条纹，保证哈希变化、真走重绘路径；无真实窗口 / 虚拟屏）：`avg_cpu_percent=1.5`，峰值 7.0%，`within_target=true`（目标 <15%）。
采样方式：`ps -o %cpu= -p <pid>`，10s 间隔多点；该值是进程生命周期平均占用，瞬时尖峰以解锁后实测为准。

### 3.6 headless / UI 实例互斥（`mutex-test.log` / `mutex-test.sh`）

1. A 先起为 UI 实例 → 锁文件 `{"pid":3601,"session":"round2-B-A",…}`。
2. B 再起为 UI 请求 → stderr：`已有 UI 实例 pid=3601，本实例降级 headless（不抢、不顶掉）。`
3. B 启动后锁文件仍是 A 的 pid；A `status` `ok:true`；收尾 A/B 均退出，锁文件释放，无自有孤儿进程。

## 4. 驱动侧挂钩位置（本棒未改 helper / taskcore，按写权限制留包装层）

`PolicyGate.check(...)` 与 `FocusPolicy` 门控属性已就绪，但现有驱动路径在不可改的 `helper.swift` / `taskcore.swift` 内。两处待接一行（下棒或获准改这两个文件时接入）：

1. **`helper.swift` `opWrite` / `opFocus`（focus、activate、via=cursor、keyboard_policy=activate）**
   入口先过闸：
   ```swift
   try PolicyGate.check(action: action, via: via, keyboardPolicy: keyboardPolicy)
   ```
   抛 `TaskError(code: "E_FOCUS_REQUIRED")` 即按契约错误表回包，不抬窗、不发真光标事件。
2. **`taskcore.swift` `BadgeOverlay.show()`**
   开头加：`guard FocusPolicy.shared.canShowBadge else { return }`；`none` 档或 `badge_on_task_display=false` 时徽标不画（徽标只存在于任务屏内，主屏永不绘制）。

本棒已落地的档位作用面：坞显隐（`canShowDock`）、菜单栏显隐（`canShowPanel`）、观测面板「接管」可选态（`canActivate`）均由新 UI 路径直接读门控；上述两处是驱动 / 徽标侧的剩余接缝。

## 5. 待解锁复跑（6–12）

一键命令：

```bash
bash docs/preview/round2-B/verify.sh visual    # 打印前置确认、启动命令与肉眼清单
bash docs/preview/round2-B/verify.sh nonvisual # 重跑 1–5 全部非视觉项
```

| # | 验收点 | 预期 |
| --- | --- | --- |
| 6 | 起 1 个 task | 右下角出现坞；格子是虚拟屏整屏桌面，不是窗口镜像 |
| 7 | 后台 AX 点击 | 涟漪落在按钮上；HUD 显示动作 / 通道 / 耗时；主屏像素不变、真光标不动 |
| 8 | 空闲 60s | 坞仍在、降帧、格子标「空闲」 |
| 9 | 并行 2 task | 两格，各自画面、各自动作，不串台 |
| 10 | 故意失败一次 | 红框 + 红色 HUD + 原因码；观测面板能查到同一条 |
| 11 | 折叠 48pt 圆钮 | 状态点仍可看出跑着 / 暂停 / 失败 |
| 12 | 三档截图 | `none` 无坞无菜单栏浮层；`notify` 只有菜单栏 + 坞；`allow` 才抬窗 / 真光标 |

前置：会话解锁；`status` 里 `ax_trusted / input_tap / screen_capture` 三布尔为 true。

## 6. 限制与偏差

- **截图 API**：`CGDisplayCreateImage` 在 macOS 15 已不可用，格子整屏截图改走 ScreenCaptureKit（`SCContentFilter(display:excludingWindows:)` + `SCScreenshotManager.captureImage`，`showsCursor=false`，不画系统真光标）。
- **菜单栏形态**：现有「暂停 / 继续、收起提示、退出」留在 helper 的 `Indicator`（未改）；本棒任务列表 / 档位勾选是 `MonitorMenu` 的第二条状态项。合并为一条菜单需要改 `helper.swift`，列入下棒。
- **接管输入**：观测面板的「接管」分段是占位接口（`DockInputRouter` 协议 + `StubInputRouter` 空实现）；真实事件注入属于下一步无限画布 / 平台抽象，本棒不做。
- **SCKit 枚举开销**：当前每帧 `SCShareableContent.excludingDesktopWindows` 重新枚举显示器；解锁实测若 CPU 偏高，下一步缓存 `SCDisplay` 列表、仅在屏数变化时刷新。
- **>9 任务胶囊栏**：优先级 = 失败 / 等待优先，其余按最近动作时间倒序；胶囊最多展示前 12 个，再多用滚动（下一步）。
- **CPU 口径**：自测为合成帧、`ps` 平均占用；真实虚拟屏截图 / 多任务并行的瞬时 CPU 以解锁后实测为准。
- **边界**：未做无限画布、未做 Rust 侧、未做 P2 平台抽象；坞里显示的一切都是本进程自己的窗口，不为看得清去抬目标 app 或移动真光标。

## 7. B2 复跑修复（B10 / B11 / B12）

> 现场：复跑时屏幕再次自动锁上（`/tmp/sess` 输出 `CGSSessionScreenIsLocked=1`，前台 loginwindow pid 987，证据 `docs/preview/round2-V/r2-lock-screen-proof.png`）。本轮只交付代码修复 + 编译 + 非视觉自测；**B6–B12 视觉项标「未验证（锁屏）」**，未写通过。
> 产物二进制：`/tmp/cu-r2/B2/laji-cu`；证据目录 `docs/preview/round2-B2/`；复跑 `bash docs/preview/round2-B2/verify.sh nonvisual` / `visual`。
> 写权不变：只改 `monitor.swift / policy.swift / main.swift`；`helper.swift / taskcore.swift / platform.swift / cdp.swift` 未动。

### 7.1 改动清单

| 项 | 文件 | 内容 |
| --- | --- | --- |
| B10 格级高亮框 | `monitor.swift` | `CellView.showHighlight(elementBounds:channel:ok:)`；通道色 AX 蓝 / CDP 紫 / 坐标橙，失败红；进行中 300ms，失败保持 1.5s 后淡出 |
| B11 monitor op | `monitor.swift` + `main.swift` | `opMonitor(_:)`：`fold / unfold / status`；`main.swift` 本地输入循环在分发前拦截 `op=="monitor"`，其余仍走 `helper.handle(_:)` |
| B12 徽标口径 | `policy.swift` + `main.swift` | 配置项 `badge_on_task_display`（默认 true）；`canShowBadge = level != .none && badgeOnTaskDisplay`，`none` 强制 false；`policy status` 回包带 `badge_on_task_display / can_show_badge` |

### 7.2 B10 失败 / 动作态格级红框（修复前后对比）

- **修复前**：动作结果只落在红色文字 HUD 与失败红点上；`TaskAction.elementBounds` 拿到了但格子上没有任何目标框。
- **修复后**：
  - 高亮矩形按 `elementBounds`（全局、左上原点）对照 `state.displayBounds` 映射到格子内坐标，超出边界 5% 容差丢弃。
  - 颜色：`ax` → 蓝 `#5C8FEF`；`cdp` → 紫 `#9B6BE6`；`cursor`（坐标）→ 橙 `#F2994A`；`ok=false` 一律红 `#D96B6B`（`CellView.channelColor(channel:ok:)`）。
  - 时序：成功 / 进行中保持 300ms；失败保持 1.5s 便于人眼捕捉，随后 0.25s 淡出。新动作到来先清掉旧框。
- **待解锁核对**：B7（AX 蓝框落在按钮上 300ms）、B10（失败红框保持 1.5s + 红色 HUD + 原因码，观测面板同条可查）。
- **剩余接缝**：`helper.swift` 的 `auditWrap` 目前记录动作时 `elementBounds` 传 `nil`（写权本轮不动 helper）；`taskcore.swift` 内部起屏 / 探测路径记录的 `TaskAction` 已带 `elementBounds`。待 helper 获准改时，把写入路径拿到的元素 rect 带进 `auditWrap` 记录即可，格子侧无需再改。

### 7.3 B11 折叠 fifo 入口（修复前后对比）

- **修复前**：折叠只能靠鼠标手势点圆钮；脚本 / 外部调用无法驱动或读取坞状态。
- **修复后**：新增 op，与 `task` / `policy` 同风格：

  ```jsonl
  {"id":1,"op":"monitor","action":"status"}
  {"id":2,"op":"monitor","action":"fold"}
  {"id":3,"op":"monitor","action":"unfold"}
  ```

  `status` 回包：`{folded, cellCount, running, paused, failed}`；非法 action 回 `ok:false` + 中文错误。
- **非视觉证据**：`monitor-op.jsonl` / `monitor-op-run.log`（status→fold→status=folded→unfold→bogus 五条回包）；`MonitorDock.fold() / unfold() / isFolded / statusSnapshot()`。
- **接缝说明**：`helper.dispatchOp` 的 switch 在不可改的 `helper.swift` 内，未加 `"monitor"` case；拦截放在 `main.swift` 的 `runInputLoop()`（headless / UI 两条分支都走它），`op=="monitor"` 转 `opMonitor`，其余原样 `handle(req)`。

### 7.4 B12 notify 档徽标口径（修复前后对比）

- **修复前口径冲突**：代码 `canShowBadge = level != .none`（notify 下画徽标），B 棒报告文字却写「notify 只有菜单与坞」。
- **统一后口径**（代码与文档一致）：
  - 徽标**只允许画在任务虚拟屏内**，主屏永不绘制；它是「这窗口归 laji 管」的唯一线索，`notify / allow` 默认可画。
  - 配置项 `badge_on_task_display`（`~/.laji/cu.json`，默认 `true`）可关任务屏内徽标；`none` 档强制不画，忽略该开关。
  - `canShowBadge = level != .none && badgeOnTaskDisplay`；`policy status` 回 `badge_on_task_display` 与 `can_show_badge`。
- **非视觉证据**：`selftest-policy.json` 的 `badge_check`：`persisted_off=true`（开关落盘往返）、`none_blocks_badge=true`（none 档强制不画）。
- **剩余接缝**：`taskcore.swift` 的 `BadgeOverlay.show()` 仍需在入口加 `guard FocusPolicy.shared.canShowBadge else { return }`（§4 第 2 条）；本轮写权不含 taskcore，未接。

### 7.5 编译与非视觉自测（B2）

- 编译：`LAJI_CU_OUT=/tmp/cu-r2/B2/laji-cu bash scripts/build-computer-use-helper.sh`，exit 0，**warning 0 / error 0**（`build-clean.log`）。
- 自测结果（`docs/preview/round2-B2/`）：
  - `selftest-layout.json`：1/2/4/5/9/12 布局分档不变。
  - `selftest-policy.json`：三档默认 / env 覆盖 / 非法回落 / 落盘往返 + 徽标开关轮。
  - `selftest-headless.json`：`windows=0, menu_installed=false, dock_started=false`。
  - `selftest-state.json`：ax→cdp 回退恢复、三通道全失败聚合原因。
  - `selftest-platform.json` / `selftest-permission.json`：平台矩阵与权限引导回归通过。
  - `selftest-cpu.json`：4 格假数据源 30s，均值 1.3%、峰值 6.1%，<15%。
  - `monitor-op.jsonl`：B11 五条回包如上。
- 隔离：自有 fifo `/tmp/cu-in-B2`、日志 `/tmp/cu-B2-err.log`；测试收尾无自有孤儿进程，`~/.laji/cu-ui.lock` 已释放；用户实例 59372、豆包 32155、Chrome 3466 未触碰。

### 7.6 未验证（锁屏）清单

B6–B12 全部待解锁复跑，命令与观察点见 `docs/preview/round2-B2/verify.sh visual`。本轮锁屏期间未假设任何界面可见，未截坞 / 面板 / 三档图。
