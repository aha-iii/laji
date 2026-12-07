# laji-cu 第二轮改造：分层契约与接力计划

> 本文件是**实现契约**，不是最终文档。最终架构说明见 `docs/cu-architecture.md`（由最后一棒撰写）。
> 契约里的语义不得改；具体 Swift 签名实现方可微调，但跨阶段共享的类型名与字段名必须保留。

## 0. 不可违背的硬约束（每一棒都适用）

1. **零打扰**：任何动作都不许 activate / bringFront / makeKeyAndOrderFront 目标 app，不许抬窗、不许移动真光标、不许抢前台。需要前台的路径默认**拒绝并返回错误码**。
2. **主屏零操作**：被操作的窗口必须在虚拟屏内。任何动作解析出的坐标落在主屏 → 立即返回 `E_ON_MAIN_DISPLAY`，不执行、不降级、不提示性放过。
3. **用户资产不动**：豆包（`com.bot.pc.doubao`）、用户 Chrome、Laji Electron dev 实例、用户自己的 `laji-cu`（pid 与 stdin `/tmp/cu-in`）一律不许 kill / 接管 / 顶掉。测试实例自带 fifo / 端口 / 日志 / pidfile。
4. **不谎称支持**：没在真机跑过的不许写"通过"；Windows 只做接口与能力矩阵，标 `foreground-only` + `未在真机验证`。
5. **不许回退已验收能力**：后台 AX 连打 100/100（p50 ≈ 110ms）、只读 50/50、CDP 主链路、虚拟屏进出、暂停闸门 4s 自动恢复。每次改动后复跑。
6. **虚拟屏坐标动态取**：`CGGetActiveDisplayList` 实时枚举，禁止写死 `(-1440,0)` 或 `(0,-1060)`。

## 1. 分层

```
main.swift            入口：参数解析（--headless / --session / --pidfile / --ui=0|1）
helper.swift          driver core：AX / 输入 / 读 / 截图 / shadow / gate / cdp 分发
taskcore.swift  [新]  任务模型 + 显示分配 + 动作流水 + 审计（本契约核心）
monitor.swift   [新]  监视器 UI（PiP of display）+ 菜单栏 + 观测面板
policy.swift    [新]  FocusPolicy（打扰三档）+ 权限 UX + plan/act/verify/retry
platform.swift  [新]  PlatformDriver 接口 + 能力矩阵
cdp.swift             CDP（已定稿，勿改）
```

编译脚本已改为 `sources=("$dir"/*.swift)`，新增文件放入目录即可；并行构建用 `LAJI_CU_OUT=<自己的路径>`。

## 2. 跨阶段接缝（A → B → C 共享）

### 2.1 任务模型

```swift
enum TaskStatus: String { case idle, running, paused, waiting, failed, done }

struct TaskState {
    var id: String            // 8 hex，稳定，出现在所有日志与 UI
    var label: String         // 调用方给的短名，UI 标题
    var appName: String
    var pid: pid_t
    var status: TaskStatus
    var actionCount: Int
    var startedAt: Date
    var displayID: CGDirectDisplayID
    var displayBounds: CGRect
    var fifoPath: String
    var logPath: String       // audit jsonl 路径
}

final class TaskRegistry {                       // 单例
    func start(label: String, app: String?, pid: pid_t?) throws -> TaskState
    func stop(_ id: String) throws
    func pause(_ id: String) / resume(_ id: String)
    func snapshot() -> [TaskState]               // 菜单栏 / task list / 监视器同源
    func task(forPid: pid_t) -> TaskState?
}
```

**应用占用锁**：`start` 时若该 bundle/pid 已被别的 task 持有 → 抛 `E_APP_BUSY`，错误里带持有者 `owner_task_id`。

### 2.2 动作流水（UI 与审计同源）

```swift
struct TaskAction {
    var ts: Date
    var taskID: String
    var op: String            // click / type / key / read / eval ...
    var target: String        // 元素描述或 selector
    var channel: String       // "ax" | "cdp" | "cursor"
    var ok: Bool
    var errCode: String?      // 失败原因码，成功为 nil
    var ms: Int
    var point: CGPoint?       // 屏幕全局坐标（仅点击类）
    var elementBounds: CGRect? // 目标元素 bounds（用于红框）
}

final class ActionFeed {
    func record(_ a: TaskAction)                 // 同时 append 到该 task 的 audit.jsonl
    func recent(taskID: String, limit: Int = 50) -> [TaskAction]
    func observe(_ cb: @escaping (TaskAction) -> Void)   // 监视器订阅
}
```

审计行格式（一行一条，jsonl，可 grep 可回放）：

```json
{"ts":"2026-12-05T10:00:00.123+08:00","task":"a1b2c3d4","app":"com.laji.cutarget","pid":1234,"op":"click","target":"AXButton \"CLICK ME\"","channel":"ax","ok":true,"ms":110,"point":[100,200],"bounds":[90,180,120,32]}
```

### 2.3 显示分配

```swift
final class DisplayAllocator {
    func allocate(size: CGSize) throws -> (CGDirectDisplayID, CGRect)  // 每次重新枚举，算不重叠位置
    func release(_ id: CGDirectDisplayID)
    func mainDisplayBounds() -> CGRect
    func isOnMain(_ rect: CGRect) -> Bool        // 与主屏相交即 true
}
```

- 主屏 = `CGDisplayIsMain(id) != 0` 的那块；不是"原点那块"，也不是写死坐标。
- 每 task 一块 `CGVirtualDisplay`（1440×900 起），task 结束销毁。

### 2.4 打扰策略

```swift
enum DisturbLevel: String { case none, notify, allow }   // 默认 notify

final class FocusPolicy {
    var level: DisturbLevel          // 读 ~/.laji/cu.json，环境变量 LAJI_CU_DISTURB 覆盖
    var canActivate: Bool { level == .allow }
    var canMoveCursor: Bool { level == .allow }
    var canShowPanel: Bool { level != .none }
}
```

- `none`：不弹监视器、不弹徽标、不发通知、不动光标；只有退出才结束。
- `notify`：监视器 + 菜单栏 + 行内提示，全部不抢焦点。
- `allow`：允许抬窗/真光标，仅演示用；切回默认需一次显式点击。

## 3. 错误码表（新增加，必须落到 `error` 字段）

| 码 | 含义 |
| --- | --- |
| `E_ON_MAIN_DISPLAY` | 解析出的动作坐标落在主屏，硬拒绝 |
| `E_FOCUS_REQUIRED` | 该动作需要前台，但当前打扰档位不允许 |
| `E_APP_BUSY` | 目标 app 已被别的 task 持有（带 owner_task_id） |
| `E_TARGET_NOT_FOUND` | app/pid 解析不到（禁止退化到前台） |
| `E_NOT_FRONT_MOST` | via=cursor 时目标被遮挡或不是最上层 |
| `E_NO_DISPLAY` | 虚拟屏创建失败 |
| `E_BADGE_UNSUPPORTED` | 徽标无法附着（窗口层不支持） |

## 4. 接力顺序与写权

| 阶段 | 内容 | 独占总写权的文件 |
| --- | --- | --- |
| R（进行中） | P0-1 路由、P0-2 SIGTERM | `helper.swift`, `main.swift` |
| A | P0-3 任务上下文 + 每任务虚拟屏 + 主屏守卫 + 徽标 + 审计 | `taskcore.swift`, `helper.swift` |
| B | 打扰策略 + 监视器 UI（PiP of display）+ 菜单栏 | `monitor.swift`, `policy.swift`, `main.swift` |
| C | 策略层（plan/act/verify/retry、权限 UX、通道回退）+ P2 平台抽象 + `docs/cu-architecture.md` + 报告第二轮章节 | `policy.swift`, `platform.swift`, 文档 |

同一时刻只有一棒持有 `helper.swift`。上一棒必须给出"可编译 + 已跑基线"的交接证据，下一棒才开工。

## 5. 验收清单（最终一次性给证据）

**P0-1 路由**：只给 pid 的靶 App 能收到 keyDown；目标被遮挡时 `via=cursor` 必须报错或点中目标；同一请求连续 20 次结果一致；`typed` 回读校验。

**P0-2**：`kill -TERM` 后 1 秒内进程消失、窗口回原位、无孤儿。

**P0-0 打扰**：三档各一张截图；`none` 下需要前台的用例返回 `E_FOCUS_REQUIRED`；测试靶窗启动自检相交即拒跑。

**P0-3**：并行 3 task 各打各靶，100 次动作 0 串扰；A 任务暂停时 B 的后台 AX 照常成功；日志按 task 分开。

**虚拟屏/徽标**：并行 3 task 三块屏互不重叠；主屏逐像素无差异；徽标跟随窗口且鼠标可点穿；task 结束徽标消失。

**监视器（6 条）**：画面是虚拟屏桌面而非窗口镜像；后台 AX 点击能看到涟漪 + HUD + 耗时；空闲 60s 仍在且标"空闲"；并行 2 task 两格不串；失败时有红框 + 红色 HUD + 原因码且能查到同一条审计；折叠成 48pt 圆钮仍显示状态点。

**坞（新增）**：1/2/5 任务各一张截图，分别是 360×240 / 2×2 / 3×3；每格显示 `task-N · app` 归属；并行 2 任务时两格各自有画面与光标涟漪、互不串台；主屏像素不变；4 任务并行时 `ps -o %cpu` 采样监视器 CPU < 15%。

## 5.5 监视器坞（MonitorDock）——已定方向，不许自行发明

**形态**：右下角**一个**坞窗口 + 内部网格。禁止"每任务一个 NSPanel"（scrcpy 的教训：20 个浮动窗口管不住，CPU/带宽线性叠加）。

**布局分档**（16:10，坞本身可拖拽、可吸边、可折叠成 48pt 圆钮）：

| 任务数 | 布局 | 单格尺寸 |
| --- | --- | --- |
| 1 | 单画面 | 360×240 |
| 2–4 | 2×2（或 1 大 3 小） | 360×240 |
| 5–9 | 3×3 | 200×125 |
| >9 | 只放「最近活跃 + 失败/等待确认」，其余收进任务胶囊栏；全览交给无限画布 | — |

**每格内容**：该 task 虚拟屏的画面（`CGDisplayCreateImage` 或 ScreenCaptureKit，2–5fps 起）+ 状态点 + `task-3 · Safari` 归属标签 + app 图标 + agent 光标涟漪 + 一行动作 HUD。点格子 = 放大 + 只读/接管切换。

**每块虚拟屏要像一台独立电脑**：独立壁纸（按 task 上色 + 画 task id 文字）、独立菜单栏与 Dock（系统「显示器各自拥有单独空间」开启时天然成立；**实现方必须实测并如实报告该设置的实际状态**，不许假设）。壁纸用 `NSWorkspace.setDesktopImageURL(_:for:options:)` 按 NSScreen 设置。

**LOD**：小瓦片 / 不在视口 → 降帧降分辨率（0.5–1fps，200×125）；被缩放或聚焦 → 15–20fps 并要求关键帧。本地直接 `CGImage` 贴 layer，不用 H.264。加**差帧跳过**（画面像素无变化不重绘）。目标：4 任务并行时监视器 CPU < 15%（用 `ps -o %cpu` 采样证明）。

**全览画布**：第二步再做（本棒不实现，但要留接口：每个 task 暴露 displayID + 实时帧 + 输入路由 `inject(taskID, event)`）。

## 5.6 几何守卫（CGVirtualDisplay 是真实存在的屏）

虚拟屏在桌面几何里真实存在：用户能把窗口拖进去、光标能滑进去。必须处理：

1. **窗口被拖进任务屏** → 检测（`CGWindowListCopyWindowInfo` 轮询 + 窗口 owner 非本 task 的 shim）→ 搬回主屏最近位置 + 行内提示「这块屏归 task-X 使用」。
2. **光标滑进任务屏边界** → 坞里高亮对应格子（提示"你进了它的地盘"），**不强行拦截**。
3. 几何变化（用户改分辨率/插拔显示器/改 Space）→ 重新解析 display list，任务屏 origin 变了要跟着更新，不许用缓存坐标。

新增错误码：`E_GEOMETRY_CHANGED`（动作前解析到的 display 与任务绑定不一致）。

## 6. 证据规范

每条用例四件套：**请求 JSON / 返回 JSON / 日志或截图 / 结论**。
截图命名 `r2-<块>-<序号>-<描述>.png`，放 `docs/preview/`。
报告写进 `docs/cu-test-report.md` 的"第二轮"章节，失败项单列并给修复前后对比，标注证据等级（真机实测 / 仅编译通过 / 未验证）。