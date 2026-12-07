# laji-cu 第二轮 B 棒坞视觉验收（round2-V）交接报告

> 范围：B6–B12 坞 / 菜单 / HUD / 折叠 / 三档的真机肉眼验收。
> 二进制：`/tmp/cu-r2/V/laji-cu`（四棒全量：R/A/B/P 代码同仓编译，零 warning/error，见 `build-clean.log`）。
> 自有隔离：fifo `/tmp/cu-in-V`、日志 `/tmp/cu-V-out.log`、靶名 `CU-V`；未触碰豆包 32155 / Chrome 3466 / Electron dev / 用户自有 `laji-cu` 59372 / `laji serve` 41329 / CuaDriver 65716。
> 证据目录：`docs/preview/round2-V/`。
> 口径：没在解锁态真机跑过的视觉项一律标 **BLOCKED**，不写「通过」。

## 0. 一句话结论

**B 棒代码在仓内、随 V 二进制编译通过；不依赖肉眼的自测套件（布局数学 / 配置三轮 / CPU / headless 互斥 / 能力矩阵）全部 exit 0 并留有数字证据。**
**6 项肉眼视觉验收（B6–B12）本轮全部 BLOCKED**：复测期间机器处于**锁屏态**（登录窗口「输入密码」，前台 `loginwindow` pid 987，截图 `r2-lock-screen-proof.png`），锁屏下第三方应用 AX 树与 ScreenCaptureKit 取帧对观察者隐藏，坞格拿不到任务虚拟屏画面，面板也无法在被锁的会话里正常渲染。该阻塞与二进制、代码路径无关（旧 R 时代备份二进制在同一环境复现同样现象，见 part-A 第 7.2 节）。

## 1. 本轮已取证（不依赖解锁肉眼）

命令：`LAJI_CU_UI=0 /tmp/cu-r2/V/laji-cu --self-test <suite>`，全部退出码 0。

| 套件 | 证据文件 | 结果 |
| --- | --- | --- |
| layout 布局数学 | `selftest-layout.json` | 1/2/4/5/9/12 任务六档：列、行、格尺寸、坞尺寸、帧坐标均算出且不重叠。1 格 `360×240`、坞 `384×264`；2 格 `752×512`；4 格 2×2；5/9 格 3 列、格 `200×125`；12 格溢出档复用 3×3 帧集。 |
| policy 配置三轮 | `selftest-policy.json` | 4 轮往返：缺省 `default→notify`；env 覆盖 file（env `allow` 压过 file `none`）；非法值 `bogus/zzz` 回落 `notify` 且 `invalid=true`；file 落盘读回 `allow`。 |
| cpu 负载 | `selftest-cpu.json` | 4 格假数据源跑 30s，平均 **0.70%**，目标 `<15%`，`within_target=true`；样本序列 4 / 1.9 / 0.7 / 0.4 … 0.1%。 |
| headless 互斥 | `selftest-headless.json` | headless 分支 `dock_started=false / menu_installed=false / windows=0`：不注册菜单栏与坞。 |
| platform 能力矩阵 | `selftest-platform.json` | 输出完整 `PlatformMatrix` JSON；既有 R/C/A 已验项保留标注，待解锁项标注「驱动内多 task 端到端待复跑」。 |

编译：`build-clean.log`，`warning/error/note` 行数为 0；自检 `status` 回包 `tasks:[]`、`policy.level=notify`、`ax_trusted/screen_capture/input_tap` 三布尔 true。

## 2. B6–B12 逐条状态

| # | 验收项 | 状态 | 代码在位情况 | 卡点 / 待解锁复跑点 |
| --- | --- | --- | --- | --- |
| B6 | 起 1 个 task，右下角出坞；格子画面是该虚拟屏整屏桌面（非窗口镜像） | **BLOCKED** | `MonitorDock` 单窗网格；`DisplayCapture.image(displayID:)` 按 `SCDisplay` 抓整块任务虚拟屏（`monitor.swift` 头注与 `CellView` 帧源），`showsCursor=false` 不画系统真光标；不是窗口镜像。 | 锁屏期 `task start` 起不来（靶 AX stub），无任务屏可抓；坞面板在锁会话里未渲染。需解锁后起 1 task，截图右下角坞与格内整屏桌面。 |
| B7 | 后台 AX 点击：坞里涟漪落在按钮上 + HUD 显示动作/通道/耗时；主屏像素不变、真光标坐标不变 | **BLOCKED** | `CellView.renderAction(_:)`：HUD 文本 `op target · channel · tail · ms`；`showRipple(globalPoint:)` 按任务屏 bounds 归一化把涟漪落到格内对应坐标，蓝点 24→56pt 0.6s 展开淡出；`ActionFeed.observe` 驱动更新。 | 无可用 AX 靶，未产生后台点击；主屏前后截图 diff 与真光标 `CGEvent(location)` 前后值未取证。解锁后用 AX 直投 pid 点击，对照主屏截图与光标坐标。 |
| B8 | 空闲 60s：坞仍在、降帧、标「空闲」 | **BLOCKED** | LOD 帧预算：聚焦格 16fps、普通格 3fps、>30s 无动作 0.5fps（`interval`）；`TaskStatus.idle` 文案「空闲」、灰蓝色状态点；画面像素无变化跳过重绘（`thumbHash` 比对）。 | 需真实任务静置 60s 拍 0s / 60s 两张截图；锁屏态无任务可静置。 |
| B9 | 并行 2 task：坞里两格，各自画面、各自动作、不串台 | **BLOCKED** | `cells: [taskID: CellView]` 按 `TaskRegistry.snapshot()` 同步；涟漪/HUD 各自绑 `state.id`；`prioritized` 按最近活跃 + 失败/等待排序。 | 两个并行 task 起不来；两格隔离与不串台未肉眼验证。 |
| B10 | 故意失败一次：红框 + 红色 HUD + 原因码；观测面板能查到同一条 | **部分代码在位 / BLOCKED 取证** | 失败动作：HUD 文本 `textColor=systemRed`，尾部显示 `errCode`；观测面板 720×480，最近 50 条 `ActionFeed.recent(taskID:limit:50)`，与 audit.jsonl 同源。**缺口：仓内未找到格级红色边框 / 红框图层**（无 `borderColor/borderWidth/redBox` 实现），失败目前仅靠红字 HUD + 失败态红点表达；「红框」需解锁前补一个失败边框图层或确认口径放宽为红点+红字。 | 需解锁后点一个被遮挡 / 不存在元素，拍红 HUD + 原因码，点开格进观测面板核对同一条记录；红框图层是否补齐待评审。 |
| B11 | 折叠成 48pt 圆钮后仍能看出状态（跑着 / 已暂停） | **BLOCKED** | `collapsedSize=48`；折叠态深色圆底 + 汇总状态点 `circleDot`，颜色随汇总状态；`circleTapped` 手势在展开/折叠间切换；`collapsed` 状态位已留。**缺口：折叠目前只能点圆钮手势触发，fifo 协议没有折叠/展开入口**；解锁后若需脚本化截图，需补一个 dock 折叠控制 op 或经 AX 点圆钮。 | 需解锁后分别在 running / paused 态拍折叠圆钮两张截图。 |
| B12 | 三档各一张截图：`none`（全程无坞无徽标）/ `notify`（只有菜单与坞）/ `allow` | **BLOCKED** | `FocusPolicy`：`canShowDock / canShowPanel / canShowBadge = level != .none`；`canActivate / canMoveCursor = level == .allow`；`MonitorDock.applyPolicy` 与 `BadgeOverlay` 显隐均挂 policy 观察；`policy set {level}` op 可改档并落盘 `~/.laji/cu.json`。**口径偏差待核**：当前 `notify` 档 `canShowBadge=true`（徽标也显示），而验收口径写「notify 只有菜单与坞」；若口径要求 notify 藏徽标，需把 `canShowBadge` 改为仅 `allow`，或在评审中确认口径。 | 需解锁后逐档 `policy set none/notify/allow` 各拍一张；none 验证坞/菜单/徽标全隐，allow 验证允许抬窗/真光标。 |

## 3. 代码清单（本仓 B/P 相关，本轮未改写）

- `monitor.swift`：`MonitorDock`（坞网格 / 拖拽吸边 / 折叠圆钮 / 优先级裁剪 >9）、`CellView`（整屏帧 + 涟漪 + HUD + LOD + 帧哈希去重）、`ObservationPanel`（720×480、50 条流水、暂停/恢复、接管开关）、`MonitorMenu`（菜单栏、档位切换、任务聚焦）。
- `policy.swift`：`DisturbLevel(none/notify/allow)`、配置文件/env/非法回落往返、`canActivate/canMoveCursor/canShowPanel/canShowDock/canShowBadge` 门控、`opPolicy(status/set)`。
- `platform.swift`：`PlatformMatrix` 能力矩阵与 `--self-test platform` 出口。
- 自测入口在 `main.swift`：`--self-test layout|policy|cpu|headless|platform|state|permission`。

## 4. 与验收口径的偏差 / 待办（解锁前可先评审）

1. **B10 红框图层缺失**：失败态只有红字 HUD + 失败红点，未见格级红边框；需补 `borderColor/borderWidth` 失败图层，或确认以红点+红字为准。
2. **B11 折叠无协议入口**：折叠仅靠圆钮点击手势；脚本化复跑需要补 dock 折叠控制 op，或复跑时用 AX 点圆钮。
3. **B12 徽标档位口径**：现实现 `notify` 也显示徽标（`canShowBadge = level != .none`），与「notify 只有菜单与坞」字面口径不一致；需确认徽标归属哪一档。
4. 坞格取帧依赖 ScreenCaptureKit 拿到任务虚拟屏；锁屏 / 屏眠状态下取帧与面板渲染均不可用，复跑前置同 part-A 第 7.4 节。

## 5. 解锁后复跑步骤（沿用 B 棒 `docs/preview/round2-B/verify.sh visual` 清单，二进制换成 V）

1. 确认会话解锁：前台不是 `loginwindow`；`status` 三布尔 true。
2. 起带 UI 的自有实例：
   ```
   rm -f /tmp/cu-in-V /tmp/cu-V-out.log /tmp/cu-V-err.log; mkfifo /tmp/cu-in-V
   (sleep 600 > /tmp/cu-in-V &)
   /tmp/cu-r2/V/laji-cu --session round2-V --pidfile /tmp/cu-r2/V/pid-V \
       < /tmp/cu-in-V > /tmp/cu-V-out.log 2> /tmp/cu-V-err.log &
   ```
3. `task start` 起自建靶（AX 可读、带 frame 的 `AXWindow`），按 B6→B12 逐项截图回包；B7 对照主屏截图 diff 与真光标坐标前后值；B8 静置 60s 拍两张；B12 逐档 `policy set`。
4. 收尾：`kill -TERM $(cat /tmp/cu-r2/V/pid-V)`，确认无自有孤儿进程、`~/.laji/cu-ui.lock` 释放、显示枚举只剩主屏。

## 6. 收尾枚举（本轮结束态）

- 自有驱动 / 靶 / fifo 写端持有者 / 临时 caffeinate 均已终止，`ps` 无残留；显示枚举只剩主屏 `display 4 (0,0,1920,1080)`。
- 用户进程存活未动：`59372`（自有 `laji-cu`）、`41329`（`laji serve`）、`65716`（CuaDriver）。
- 仓内 `crates/laji-tools/bin/` 为 gitignored 构建产物：本轮临时拷入的 V 构建已用原始备份还原，源码目录 `shadow.o` 中间产物已清。

## 7. V2 改前基线（round2-V2，供坞重做前后对比的「前」）

> 优先级调整：坞要重做，本节 B6–B12 只做**改前基线**——每项最少一张截图 + 一句结论，证明当前版本确实看不清 / 不能停，不追求跑全。坞新版本由下一棒做；本棒只读、未写 `monitor.swift`。
> 二进制：`/tmp/cu-r2/F/laji-cu`；证据目录 `docs/preview/round2-V2/`。

| # | 验收项 | 基线状态 | 证据文件 | 改前结论（对比用） |
| --- | --- | --- | --- | --- |
| B6 | 右下角出坞、格内整屏桌面 | **基线 FAIL（看不清）** | `b6-main-dock.png`（主屏全图，右下角看不到清晰 Laji 坞，对应用户原话「右下角的框完全看不清、不知道在干嘛」）；`b6-preview-panel.png`（展开观测面板窗口 45607，752×512，渲染 3 格 V2-T1/T2/T3·target） | 主屏右下角坞不可辨；展开面板能看到 3 格虚拟屏整屏壁纸（金门大桥）+ 中央 HUD 动作/耗时芯片 + 底部 geometry 审计行，但入口坞在主屏上几乎不可见。 |
| B7 | 后台点击涟漪落点 + HUD；主屏像素/真光标坐标不变 | **未取证（降级）** | 复用 `b6-preview-panel.png`（中央 HUD 芯片在位） | 本轮未专门拍涟漪，未做主屏前后 diff 与真光标坐标对照；留待坞重做后复测。 |
| B8 | 空闲 60s 降帧、标「空闲」 | **未取证（降级）** | — | 未静置 60s 拍 0s/60s 两张；LOD 帧预算代码在位（见第 2 节），运行时降帧未验证。 |
| B9 | 并行多格各自动作、不串台 | **基线（复用三格图）** | `b6-preview-panel.png` | 三格各自显示对应虚拟屏壁纸与 HUD；本轮未做双格隔离的肉眼串台对照，留待重做后按格核对。 |
| B10 | 失败红框 + 红 HUD + 原因码；面板可查 | **基线 PARTIAL** | `req/resp-b10-fail.json`、`b10-fail-panel.png` | 按 name `NOPE-BTN-XYZ` 找不到元素 → 回包失败；面板 T1 格底部出现红色 HUD 失败行「click NOPE-BTN-XYZ · ax · fail · 74ms」，但**无红色元素框**（元素未找到、无 bounds）；审计 `ok:false, errCode:null`，**失败原因码未映射**。 |
| B11 | 折叠成 48pt 圆钮仍可见状态 | **基线 FAIL（崩溃）** | `req-b11-fold.json`、`resp-b11-fold.json`（超时）、`b11-fold-crash.ips` | `monitor fold` 直接触发 SIGTRAP/EXC_BREAKPOINT：栈 `AppKit -[NSWMWindowCoordinator clearDisplayAffinityForWindow:]` ← `NSWindow _setFrameCommon` ← `MonitorDock.applyCollapsed(_:)` ← `opMonitor` ← `runInputLoop`。折叠/展开在 **worker 线程 mutate 窗口 frame/displayAffinity**，脱离主线程；unfold/status 未跑成。折叠坞窗（45315，196×239）`screencapture -l` 截不出内容（透明/空内容窗）。 |
| B12 | 三档 none/notify/allow 各一张 | **未取证（降级）** | 无 cu.json（默认 notify）；`policy.swift:129-139` 门控 | 未逐档截图。代码现状：`canShowDock/canShowPanel/canShowBadge = level != .none`；`canActivate/canMoveCursor = level == .allow`。**口径偏差保留**：`notify` 档 `canShowBadge=true`（徽标也显示），与「notify 只有菜单与坞」字面不一致。 |

### 7.1 第三次崩溃定位（B 棒 / 坞重做范围，本棒未改 monitor.swift）

- 崩溃报告：`b11-fold-crash.ips`（`~/Library/Logs/DiagnosticReports/laji-cu-2026-12-05-094027.ips` 副本）。
- faultingThread 栈：`AppKit performTransactionUsingBlock` → `clearDisplayAffinityForWindow:` → `NSWindow _setFrameCommon:display:fromServer:` → `MonitorDock.applyCollapsed(_:)` → `opMonitor(_:)` → `runInputLoop()`（Foundation `__NSThread__block_start__`）。
- 根因：`opMonitor` 在输入循环 worker 线程上直接调用 `MonitorDock.fold()/unfold()`，`applyCollapsed` 在该线程 mutate NSWindow 的 frame 与 displayAffinity；AppKit 窗口事务必须在主线程，off-main 触发断点陷阱。修复方向（下一棒）：把 `applyCollapsed` / 折叠展开的窗口改动派发到主线程 `main.async`，与本棒在 `BadgeOverlay` 修的 off-main 初始化同类。

### 7.2 收尾枚举（V2 结束态）

- 自有驱动实例、三靶进程、fifo 写端持有者、自有 fifo 均已终止清理；显示枚举只剩主屏 `display 4 (0,0,1920,1080)`。
- 受保护进程存活未动：用户自有 `laji-cu` `59372`、用户 `caffeinate` `48348`、豆包 `32155`、Chrome `3466`、Electron dev、`laji serve` `41329`、CuaDriver `65716`。
