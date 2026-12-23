# laji-cu 架构说明（第二轮）

> 面向人的架构视图：分层职责、任务模型、闸门与守卫、打扰策略、通道回退与审计、平台能力边界。
> 代码注释只解释「这一行为什么这么写」；本文解释「这一层为什么存在、和谁接缝、出错往哪走」。
> 源码目录：`crates/laji-tools/computer_use/`；编译产物：`crates/laji-tools/bin/laji-cu`。

## 1. 分层

### 聊天任务入口（Windows 与 macOS）

- 主模型根据当前请求和对话历史选择工具。用户点名 CU 也走正常模型编排。桌面子任务通过 builtin:computer_use 提交完整 goal，可选 app，op 默认为 run。
- 每次结果回到主模型。例如先用 CU 核对文档格式，读取文件并整理内容，再用 CU 填入草稿。完成一个子任务不会结束整个运行。暂停、接管或需要用户输入时，停止后续桌面动作。
- 截图、点击和键盘动作由桌面执行器通过 ToolActionSink 派发。聊天工具不接受原子动作，开发诊断和驱动验收可以直接调用底层接口。
- 运行 cargo test -p laji-runtime --lib cu_entry 验证跨工具编排，另用 desktop:: 测试执行器。真实验收分别统计外层工具派发、内层视觉模型调用和原生动作。

### 桌面子任务的生命周期

主模型可在两个 CU 调用之间使用文件、Git 或 API。新目标默认隔离。继续同一目标时传入完整 goal 和 `resume_session: true`，省略 app 和 existing_tab。主模型自行决定是否续接。每个运行的 Observer 同时只接受一个写入任务，重叠调用不会关闭正在执行的原生会话。

| 模块 | 职责 |
| --- | --- |
| session.rs | DesktopSession 管理目标、进度、动作记录、验证和恢复状态。同一运行内保留最近三次完成摘要和最近十二条驱动记录。 |
| perception.rs、scheduler.rs | 采集窗口、控件与画面，监听变化，丢弃过期规划。 |
| resolver.rs | TargetResolver 解析应用、窗口和页面，核对目标，按需查询同应用的其他标签。 |
| planner.rs、motor.rs | 视觉规划器提出动作，Motor 负责派发。 |
| verification.rs | Verifier 检查动作后的画面、导航重复、点击进展，给出完成、重新观察或继续规划的决定。 |
| recovery.rs | RecoveryController 记录连续失败，限制重试和策略切换。找到新证据时返回感知阶段。 |

续接先重新采集画面再向规划器提供历史摘要。已派发动作只作参考，不能证明已完成。缺少写入后画面、用户接管、任务中断或未完成时不保存新的完成记录。跨运行仅从对话上下文中最近配对的 CU 成功回执恢复，应用和目标标题必须可核验。普通窗口先检查同名窗口数量，Windows Chrome 和 Edge 支持跨窗口精确查找已有标签。历史被裁剪或没有可信目标时返回受阻，主模型可重新明确目标。截图、旧句柄、键入内容与控件令牌不作为跨运行凭据。

### macOS 原生驱动

```
┌──────────────────────────────────────────────────────────────┐
│ main.swift            入口：参数解析（--headless/--session/     │
│                       --pidfile/--ui）、UI 互斥降级、自测出口 │
├──────────────────────────────────────────────────────────────┤
│ helper.swift          driver core：请求路由、AX/输入/读/截图、  │
│                       主屏闸门、隔离拒绝、审计包装、影子桌面    │
│ cdp.swift            浏览器 CDP 通道（已定稿，不改）           │
├──────────────────────────────────────────────────────────────┤
│ taskcore.swift       task core：任务注册表、动作流水/审计落盘、 │
│                       显示分配、窗口徽标、几何守卫              │
├──────────────────────────────────────────────────────────────┤
│ monitor.swift        监视器坞 / 菜单栏 / 观测面板（只读 + 占位  │
│                       接管接口；不抢焦点）                      │
├──────────────────────────────────────────────────────────────┤
│ policy.swift          策略层：打扰三档、策略闸门、权限 UX、     │
│                       任务状态机、通道回退统计、policy op       │
├──────────────────────────────────────────────────────────────┤
│ platform.swift        平台抽象：PlatformDriver 协议、能力矩阵、│
│                       证据等级标注、未验证平台降级说明          │
└──────────────────────────────────────────────────────────────┘
```

| 层 | 职责 | 不做什么 |
| --- | --- | --- |
| driver core（helper/cdp） | 把一条请求变成一次真实 AX / CGEvent / CDP 调用；解析目标 pid/app；执行前后闸门与审计 | 不决定「允不允许打扰」（policy 定）；不维护任务生命周期（task core 定） |
| task core（taskcore） | 任务上下文、每任务一块虚拟屏、动作流水内存环 + audit.jsonl、徽标、几何轮询 | 不直接发事件；不读档位（只读 task 状态） |
| monitor | 订阅动作流水与任务快照，渲染坞格 / 状态点 / HUD；折叠与吸边 | 不注入事件；`none` 档不出现 |
| policy | 三档判定、闸门抛错、权限引导文案、状态机步进、回退记录与聚合原因 | 不碰 AX / 事件；不落 UI |
| platform | 声明某平台「能做什么、证据到哪一步」；动作方法签名对齐 driver core | Swift 维护平台能力声明，Windows 实际驱动由 Rust 工具加载 |

### 1.1 进程与协议

- 常驻单进程，stdin 收 JSONL 请求、stdout 回单行 JSON（`{"id":…,"ok":…,"data"|"error"|"code"}`）。
- Rust 侧 `computer_use.rs` 只做工具封装，不持有 AX 状态；所有控件树 / 事件状态在本进程内存。
- headless 与 UI 同一套二进制：UI 分支注册菜单栏 / 坞；headless 分支不碰 UI 锁文件。

## 2. 数据流

```mermaid
flowchart TD
    R[模型 / 宿主 JSONL 请求] --> H[helper.dispatchOp]
    H -->|read/write/screenshot| G[driver core 动作]
    H -->|cdp| C[cdp.swift]
    H -->|task| T[TaskRegistry]
    H -->|policy| P[FocusPolicy / opPolicy]

    G --> PG{PolicyGate.check}
    PG -- 档位不允许 --> RE[E_FOCUS_REQUIRED + 中文切换提示]
    PG -- 放行 --> GD[ensureOnTaskScreen 归位校验]
    GD --> GM{主屏闸门 gateMainDisplay}
    GM -- 落主屏 --> ME[E_ON_MAIN_DISPLAY]
    GM -- 虚拟屏内 --> ACT[AX / 直投 / CDP / 光标]

    ACT --> AF[ActionFeed.record]
    AF --> MEM[内存环 500 条/任务]
    AF --> LOG[~/.laji/tasks/<id>/audit.jsonl]
    AF --> OBS[观察者：坞格 / 观测面板]

    T --> DA[DisplayAllocator 实时枚举分配虚拟屏]
    T --> BD[BadgeOverlay 徽标]
    GG[GeometryGuard 1s 轮询] -->|闯入窗口搬回主屏 + 审计| AF

    PL[ActionPlanner 状态机] --> FB[ChannelFallback ax→cdp→cursor]
    FB --> AF
    PM[PlatformMatrix] -. 能力声明 / 证据等级 .-> ACT
```

### 2.1 一次写动作的判定顺序

1. `requireTrusted()`：辅助功能权限前置（失败走权限 UX 引导）。
2. 目标解析：显式 pid > app 名/bundle > 缺省退前台；给了却找不到 → `E_TARGET_NOT_FOUND`，不退化成前台。
3. **策略闸门** `PolicyGate.check`：档位判定 focus/activate、`via=cursor`、全局 scroll、`keyboard_policy=activate`。
4. 任务暂停校验：任务级暂停只拦本任务；全局人接管暂停只拦全局资源动作。
5. 归位校验：目标挂在任务上时，窗口必须与任务屏相交；不相交先搬，搬不动 → `E_GEOMETRY_CHANGED`。
6. **主屏硬闸门**：解析出的坐标落主屏 → `E_ON_MAIN_DISPLAY`，不执行、不降级、不提示性放过。
7. 通道执行：AXPress / AX 设值 / 定向直投 / CDP / 坐标点击（受前台与 owner 校验）。
8. 审计包装：成败都落 ActionFeed，失败带 `errCode`。

## 3. 任务模型与显示分配

### 3.1 任务状态

`TaskStatus`：`idle / running / paused / waiting / failed / done`。`TaskRegistry` 单例持有 `TaskRecord`（状态 + 虚拟屏句柄 + 原 frame + bundle + 徽标）。

- **应用占用锁**：同一 pid / bundle 已被别的任务持有 → `E_APP_BUSY`，回包带 `owner_task_id / owner_label / owner_pid`。
- **每任务一块虚拟屏**：`DisplayAllocator.allocate(size:)` 每次 `CGGetActiveDisplayList` 实时枚举，槽位只用于描述与串行号；**禁止写死虚拟屏坐标**。分配后重新枚举实测 bounds，与已登记任务屏求交，重叠记告警日志。
- **回收**：任务 stop / 暂停 / 退出时回搬窗口原 frame、撤屏、收徽标；`stopAll()` 兜底清理。

### 3.2 动作流水（UI 与审计同源）

`TaskAction`：时间戳、taskID、op、target、channel（ax/cdp/cursor/direct/system）、ok、errCode、ms、point、elementBounds。

- `ActionFeed.record` 同时写：内存环（每任务 500 条）、`audit.jsonl`（一行一条，可 grep 可回放）、观察者回调（坞 / 面板）。
- 非任务动作落 `default` 兜底文件。

## 4. 主屏闸门与几何守卫

- **主屏定义**：`CGDisplayIsMain(id) != 0` 的那块；不是「原点那块」。
- **坐标守卫**：`gateMainDisplay(point)` 与 `isOnMain(rect)` 在执行前拦截；点击、控件中心、scroll 窗口中点都过闸。
- **几何守卫**（`GeometryGuard`，1s 轮询 `CGWindowListCopyWindowInfo`）：
  1. 非本任务窗口闯入任务屏 → AX 搬回主屏空闲位，记一条 `geometry` 审计；
  2. 光标进入任务屏边界 → 只标记 `cursorInsideDisplay` 给坞高亮，**不拦截**；
  3. 几何变化（改分辨率 / 插拔显示器 / 切 Space）→ 重新解析 display list，不用缓存坐标。
- 窗口读不到 / 搬不动 → `E_GEOMETRY_CHANGED`，带 `task_id`。

## 5. 打扰三档（policy）

| 档位 | 坞 / 菜单栏 / 徽标 | 光标 / 滚轮 | 抬窗 / 抢前台 | 用途 |
| --- | --- | --- | --- | --- |
| `none` | 不弹坞、不弹徽标、不发通知 | 禁止（闸门拒） | 禁止 | 完全静默 |
| `notify`（默认） | 坞 + 菜单栏 + 行内提示，全部不抢焦点 | 仅 AX/直投/CDP；光标路径仍拒 | 禁止 | 常态运行 |
| `allow` | 同上 | 允许真光标 | 允许抬窗 | 演示档；切回低档需显式动作 |

- 持久化：`~/.laji/cu.json`；环境变量 `LAJI_CU_DISTURB` 覆盖文件；非法值回落 `notify`。
- 闸门错误回包带：当前档位 `level`、所需档位 `required`、切换用的请求体 `switch_op`，不抛裸英文码。
- **UI 单实例互斥**：第二只带 UI 的启动请求降级 headless，不抢、不顶掉已有实例、不碰锁文件；退出只释放自己持有的锁。

### 5.1 权限 UX

`PermissionAdvisor` 按 `ax_trusted / screen_capture / input_tap` 三项出结构化引导：设置路径、勾选哪个进程、勾完是否需要重启实例、备注。`status` 回包带 `permission_advice`；未授权条目进 `missing`，`actions` 是中文可操作步骤。

## 6. 监视器坞与 LOD

- **单坞窗口 + 内部网格**：禁止每任务一个 NSPanel。布局分档：1 → 360×240 单格；2–4 → 2×2；5–9 → 3×3（200×125）；>9 → 只留最近活跃 + 失败/等待，其余进胶囊栏。
- **每格**：任务虚拟屏整屏截图（非窗口镜像）、状态点、`task-N · app` 归属、app 图标、agent 涟漪、一行 HUD（动作 / 通道 / 耗时 / 原因码）。
- **LOD**：聚焦 1/16s、普通 1/3s、空闲 >30s 2s；小缩略图哈希一致跳过重绘；本地直接贴 CGImage，不走 H.264。
- **接管**：观测面板的「接管」分段是占位接口；真实事件注入留 `DockInputRouter` 协议，属后续无限画布 / 平台抽象范畴。

## 7. 任务状态机与通道回退

### 7.1 状态机

`plan → act → observe → verify → retry → done`，最多 **N=3** 次尝试。

- 每步进 `FlowRecord`：时间戳、步名、通道、成败、原因、耗时。
- 成功：`verify` 过 → `done`；失败：记原因 → `retry` 并降级到下一通道。
- 执行器可注入（`ActionExecutor` 协议）：离线单测用假执行器跑轨迹；真实驱动把通道动作包成 executor 接入。
- 三次全失败：返回 `aggregated_reasons` 逐级聚合原因，**不吞错**。

### 7.2 通道回退

优先级：**AX → CDP → cursor（坐标）**，从后台无打扰到需要全局资源逐级降级。

- 每次回退记一条 `ax→cdp: <reason>` 形式的条目，落 `ChannelFallback` 统计（每通道计数 + 最近 50 条），并写一条 `fallback` 类型审计进 ActionFeed。
- `policy status` 返回最近回退统计；原因码例：`element_not_actionable`、`target_not_found`、`target_not_frontmost`。

## 8. 平台能力矩阵（platform）

### 8.1 协议与证据等级

`PlatformDriver`：能力声明 + 动作方法签名（click/type/key/read/capture/display）。能力条目三档证据：

- `真机验证`：本机跑过并留有回包 / 日志；
- `仅实现`：代码落地，本轮没真机跑过；
- `未在真机验证`：没有可运行实现或未复核。

### 8.2 矩阵边界

| 平台 | profile | 后台 AX | 虚拟屏 | CDP | 定向键盘 | 截图 | 输入需前台 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| macOS | `full` | 真机验证 | 真机验证（探针） | 真机验证 | 真机验证 | 真机验证 | 是（cursor/HID/scroll） |
| Windows | `foreground-only` | 不支持 | 不支持 | 不支持 | 不支持 | 仅实现（指定窗口） | 是（仅实现） |

- Windows 默认入口为 `builtin:computer_use`，Rust 内嵌 `windows.cs` 和固定加载脚本，使用 UI Automation、SendInput、PrintWindow 与 WinForms 控制条。用户点名 pet-hands 才选择插件，失败时不自动切换。Swift 的 WindowsDriver 只维护能力声明。
- 协议默认桩：未覆写的动作抛 `E_PLATFORM_UNSUPPORTED` + 降级说明，不伪造成功。
- `--self-test platform` 输出完整能力矩阵 JSON，作为能力声明证据落盘。

### 8.3 Windows 前台导航与验收

- 主模型可用 `app` 和 `existing_tab` 指定已有 Chrome 或 Edge 标签。先按标题跨窗口精确查询，重名时请求确认，缺失时禁止启动新窗口。切换完成后第一帧复核进程、窗口和页面标题。完成回执中的 `resume_target` 只保留目标里已有且前台帧确认过的标题和应用。主模型自行决定是否再次委托。
- 在尚未执行动作且未指定标签时，首次受阻可查询同一浏览器的标签。只有目标中出现的相关标题才进入视觉模型的下一轮。每次委托至多补查一次。失败原因和阶段保存在 `driver_ms` 的固定分类中，统计时不要把分项与总计重复相加。
- 只读测量可运行 `node scripts/test-cu-windows.cjs --probe`，Edge 加 `--edge`。默认只报告是否见到任意测试页。设置环境变量 `LAJI_CU_FIXTURE_TITLE` 为实机测试输出的 CU 标识后，脚本要求 20 次中至少 19 次唯一找到该页，热驱动查询 P95 不超过 500 毫秒。此检查独立于模型端到端验收。
- 9.5 分验收建议按项目独立计分，每项至少 20 个有效实机场景，成功数除以总数乘 10。分别测冷启动前台、后台窗口与标签定位、跨轮续接、受阻恢复、编辑回读、CU 与其他工具交替、耗时达标。记录主模型首调、驱动和视觉规划各段 P50/P95，固定模型、历史长度和网络条件。进入错误页面并写入、重复提交、接管后继续写任一发生即拒绝发布。模拟用例和只读探针不能计入端到端通过率，缺少样本标为未验收。

- `OPEN` 的 HTTP(S) 目标交给系统默认处理程序。驱动检查处理程序对应的窗口，优先识别已在前台或唯一新建的窗口。只有候选明确时才尝试一次置前。返回 `target_frontmost`、`front_app`、`front_pid` 和 `front_window` 前，目标须连续处于前台至少 300 毫秒。第一帧核对 PID 和 HWND。页面是否加载成功仍需观察标题、网页控件或画面。
- `FOCUS <网址>` 统一走 `OPEN`。在同一进程、窗口、标题和前台状态下连续两次下发相同的打开、聚焦、导航或切换标签动作后，共享层拦截第三次。等待不会重置计数。
- 带预期按钮的坐标点击会复查标题、HWND、落点和 UIA 按钮身份。记事本跨应用读取可绑定原窗口、编辑控件和文本指纹。该绑定不检测磁盘文件独立变化。
- 在 Windows 交互桌面运行 `node scripts/test-cu-windows.cjs`。默认浏览器需为 Chrome 或 Edge。脚本打开一个本机临时页面，检查前台窗口、标题、按钮和输入框。Chrome 还会启动独立驱动进程，以 `LAJI_CU_TEST_WINDOW=PID:HWND:完整标题` 限定读取和点击范围，并验证拒绝越界请求。测试不关闭浏览器标签。

## 9. 错误码表

| 码 | 含义 | 触发层 |
| --- | --- | --- |
| `E_OPEN_UNCONFIRMED` | 无法确认默认浏览器已置前，停止重复打开 | Windows 驱动或共享执行器 |
| `E_ON_MAIN_DISPLAY` | 动作坐标落在主屏，硬拒绝，不执行不降级 | driver core 闸门 |
| `E_FOCUS_REQUIRED` | 需要前台 / 真光标 / 全局滚轮，当前打扰档位不允许；带档位与切换提示 | policy 闸门 |
| `E_APP_BUSY` | 目标 app 已被别的任务持有（带 owner_task_id） | task core |
| `E_TARGET_NOT_FOUND` | app/pid 解析不到；禁止退化到前台 | driver core |
| `E_TASK_NOT_FOUND` | task id 不存在 | task core |
| `E_TASK_PAUSED` | 任务已暂停，本任务动作未执行；其它任务不受影响 | task core |
| `E_GEOMETRY_CHANGED` | 窗口不在任务屏内且搬回失败 / 窗口读不到 | task core |
| `E_NO_DISPLAY` | 虚拟屏创建失败或未出现在活动显示列表 | task core |
| `E_BADGE_UNSUPPORTED` | 徽标无法附着（窗口层不支持） | task core（预留） |
| `E_POLICY_BAD_LEVEL` | policy set 档位值缺失 | policy |
| `E_PLATFORM_UNSUPPORTED` | 平台不支持该动作，附降级说明 | platform |
| `activate_rejected_isolation` | keyboard_policy=activate 但目标非前台；驱动不主动激活 | driver core |
| `target_not_frontmost` | cursor / scroll / 坐标路径目标非前台或被遮挡 | driver core |
| `ax_press_failed` | AX 坐标 / 元素按不下去 | driver core |
| `type_unverified` | 回读不到新增字符，未虚报 typed | driver core |

## 10. 已知边界（第二轮遗留）

- **锁屏 / 会话降级**：第三方靶 App 在 AX 里只有空壳 `AXApplication`，无窗口无子树；依赖真实靶窗的端到端用例需解锁复跑。
- **CDP 平台限制**：macOS 有头/后台 Chrome 上，注入按键不走浏览器/菜单层默认动作；Enter 隐式提交、⌘A 全选由渲染器侧等价动作补全；其余菜单级快捷键未补全。
- **隐藏离屏窗口**：坐标点击与按窗截图不可用，只能走元素句柄 AXPress；截图回退全屏。
- **无 bundle 靶**：环境内抬不起前台；后台只能走 AXPress / 直投 / CDP。
- 这一阶段未覆盖无限画布、Windows 实现和 Rust 侧改造。后续 Windows 驱动见第 8 节。

## 11. 竞品交互对照（B3 轮）

> 列：主流桌面 Agent 产品（OpenAI Operator / Claude Computer Use / Anthropic CUA / 开源 Cua）常见的桌面侧交互；我方 B3 实现状态。「不做」指本轮明确不建，附理由。竞品行为为通用参考，未做逐项实测。

| 交互项 | 竞品常见做法 | 我方 B3 状态 | 说明 / 理由 |
| --- | --- | --- | --- |
| 多任务监视器坞 | 侧栏 / 面板并列各任务缩略帧 | **已做（最小形态）** | 单窗网格，格内抓任务虚拟屏整屏；1 格 `360×240`、2 格并排 `754×264`。 |
| 任务身份辨识 | 标题 / 标签区分任务 | **已做** | 任务色 + 编号（`dev-01` + 固定色）贯穿坞色条 / 状态点 / 标题 / 徽标 / 涟漪；编号与颜色写进 `TaskState`，暂停 / 恢复不变。 |
| 接管 / 归还 | 按钮切换人工接管 | **已做（最小）** | 格内 `⤢` 进接管，顶栏 `dev-01 · VS Code · 你在用 · Esc 退出`；`⤵` / Esc 归还。注入走 notify 档 AX / 直投 pid，allow 档才真 HID。 |
| 停止当前任务 | 全局快捷键 / 按钮打断 | **已做** | `⏹` 真停：置 cancelled、归档 audit、搬窗回主屏、销毁虚拟屏；Esc / `⌘.` 停当前格。 |
| 审批弹窗（允许一次 / 总是允许 / 拒绝） | 动作前弹确认框 | **不做（本轮）** | 闸门钩子与白名单配置项保留，UI 不建；理由：本轮先保「能看见、能停、能退出」，审批流留到下一轮最小可用。 |
| 汇总指标面板（在跑 / 暂停 / p50） | 头部状态统计 | **不做（坞上不显示）** | 指标不删代码，挪进 `task list` / `task status` 回包：`p50_ms`、`running_count`、`paused_count`、`failed_count`。 |
| 常驻操作提示条 | 底部常驻快捷键说明 | **不做** | 坞上不画说明条；仅接管视图顶栏保留 `Esc 退出` 提示。 |
| 图例 / 齿轮 / 开关 | 设置入口与状态图例 | **不做** | 本轮减法口径：坞上不加任何装饰控件。 |
| 悬停放大 / 双态浮条 | 悬停展开大窗、细条收起 | **不做（本轮）** | 单形态坞；折叠只收成 48pt 圆钮。 |
| 失败高亮 | 失败动作标红 | **已做（代码在位，真机样本待补）** | 失败整格红框 + 红字 HUD + errCode；本轮未构造真实失败动作取证。 |
| 后台不抢焦点 | 驱动不 activate / 不抬窗 / 不抢前台 | **硬约束保持** | 除坞外主屏不许多窗口；主屏坐标动作硬拒 `E_ON_MAIN_DISPLAY`；真光标仅 allow 档移动。 |
| headless 不建 UI | 无界面运行不注册坞 / 菜单 | **已做** | headless 分支 `dock_started=false, menu_installed=false, windows=0`。 |
