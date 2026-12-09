# 换底座：窗口绑定 / cua 默认 —— 进度与未决账

> 编译：`bash scripts/build-computer-use-helper.sh`，要求零 error / 零 warning。
> 本轮口径：按四小步顺序，每步编译 + 冒烟；虚拟屏路径整套保留、默认不可达；
> **真删** helper 点击/打字、`shadow.m` 本轮不做；失败照实交，不特判。

## 一、已落地（编译通过 + 自动化冒烟确认）

### ① 默认驱动切 cua（native 保留可回滚）
- `monitor.swift` `usesCuaBackend` 默认 `cua`；env `LAJI_CU_INPUT=native` 显式切回 native，旧 native 实现一行未删。
- daemon / 上下文不可用时，原有 `cuaDaemonAvailable()` 闸门仍回落 native 并记失败计数。

### ② 窗口绑定（任务对象 = `(pid, window_id)`）—— 代码落地
**第 1 小步（解雷旁路）**
- `gateMainDisplay`：改为 pid 感知，`record.windowBound == true` 时旁路主屏硬闸门（`E_ON_MAIN_DISPLAY`）；5 处调用点（scroll / click_at / AXPress 回落中心 / 其余中心 / inject 路径）全部补传 pid。
- `ensureOnTaskScreen`：窗口绑定记录 no-op，不再搬回校验。
- `GeometryGuard.tick`：窗口绑定记录整段跳过第三方窗驱逐（旧逻辑会把用户自己的窗当闯入者搬走，事故级）。
- `BadgeOverlay.show()`：窗口绑定记录直接不画，主屏不再出现 `Laji · dev-0N` 浮标。

**第 2 小步（真正换绑定）**
- `TaskState` 新增 `windowBound: Bool`、`windowID: UInt32`，并进 dict 输出。
- 新任务：给 pid 直接挂接；只给 app 且未在运行时走 cua `launch_app`（后台起、不抢焦点），回执带 pid + windows；再 `list_windows` 挑 layer-0 主窗（跳过 `window_sharing_indicator`，优先在屏、按 `z_index` 最大），把 `window_id` 记进 TaskState。
- `start` 不再 `allocate` / `move_in_handle_v2` / 造 `CGVirtualDisplay`；`stop` / `stopAll` 对窗口绑定记录只解绑，不 `move_out`、不 `release`。
- 虚拟屏入口加注释「已由窗口绑定取代，勿启用」；`opShadow`（shadow.m 造屏搬窗）入口同样标注勿启用。
- 取景几何：新增 `currentBounds()`；display 模式取任务屏，窗口绑定（displayID=0）按目标窗落在的屏取坐标系，拿不到窗回落主屏整屏。`takeoverGeometry` 守卫从 `displayID != 0` 改为 `takeoverPID != 0`。
- `snapshot()` 对窗口绑定记录跳过 `CGDisplayBounds(0)` 回读，bounds 用启动解析的窗口 frame。

**第 3 小步（抓帧与快照）**
- 抓帧：`tick()` 窗口优先、整屏回退；窗口绑定的整屏回退落到主屏（`CGMainDisplayID()`），不再因 displayID=0 被守卫挡掉。
- 快照：`CuaWindowCtx` 补 `revision` / `snapshotID`；`get_window_state` 按 `pid + window_id + ui_tree_revision` 缓存（100ms 复用），click / scroll / type_text 回执带 `ui_tree_revision` 供 `stale_revision` 守卫。
- 实测回执字段：`ui_tree_revision=1796510947829392`、`snapshot_id=s00000001`、`capture_id=...`、elements 9 个，字段名与现驱动一致。

**第 4 小步（老能力回归，已自动化的部分）**
- 点击：helper `click` 命中按钮，AX 读回 `按钮被点了 1 次`。
- 输入：helper `type` 写入，AX 读回输入框 `hello`。
- 暂停 / 恢复：RPC `pause` → status `paused`，`resume` → status `running`。
- 停止：`stop` 日志 `窗口已解绑（未搬窗、未撤屏）`，tasks 归 0；`audit.jsonl` 三条（read/click/type）已归档。
- 代码路径保留未动：坞三态、审批闸门、`E_HUMAN_TAKEOVER`、`E_TASK_STOPPED`、`E_TASK_PAUSED`、Esc / 点外面归还、panic 热键、按 task 审计流水。

### ④ 窗口抓帧 + 枚举复用
- `DisplayCapture.currentContent()` 枚举 250ms 复用；`image(pid:)` SCK 窗口 filter 直取目标窗；`tick` 窗口优先整屏回退。
- 冒烟（pid 28325 / win 15332）：`[capture] window ... ok 640x452`，真实窗内容，非黑块。

### ⑤ 全局监听误退修复（上一轮代码，待真机连点复测）
- 根因：`NSEvent.mouseLocation`（左上原点）与 `NSWindow.frame`（左下原点）混用；新增 `panelFrameTopLeft(_:)` 翻坐标系再比，300ms 打开冷却保留。

## 二、未落地 / 待⑥真机验收（不默认没坏）

1. **主屏零打扰**：起任务前后各记一次显示器数、光标坐标、前台 app；本轮只采到单屏（1 块在线）、无虚拟屏长出；起前/起后光标与前台对照待⑥正式采。注：靶由脚本 `open` 拉起，`open` 本身会置前台；驱动绑定路径已不调 activate/unhide。
2. **遮挡抓帧**：窗口被别的窗**完全遮挡**时窗口级抓帧仍出真实内容 —— 代码路径是 SCK `desktopIndependentWindow` filter（理论合成窗口内容），独立 swift CLI 因未初始化 CGS/SkyLight 跑不起 SCK，只能在打包好的 `laji-cu` 进程内搭遮挡场景复测，留⑥。
3. **3 个全新实例 3/3 稳**：单实例 busy 占用按 pid/bundle；多实例需 `creates_new_application_instance` 起隔离实例，留⑥搭三靶连起。
4. **端到端 p50**：要明显优于旧 210–470ms；「窗口抓帧省的」与「快照缓存省的」分段分开算，留⑥计时。
5. **连点不误退**：面板 3 秒内 ≥8 连点不退接管；靶窗 AX 计数 == 点击数（防双发），留⑥。
6. **GUI 回归逐条点验**：坞三态（展开/药丸/折叠）、审批弹框、Esc 归还、点外面归还、panic 热键 ⌃⌥⌘.、`E_HUMAN_TAKEOVER` 闸门、audit.jsonl 落盘。
7. **证据落盘**：坞+面板同框真机截图；AX 读回一组（含 3 实例）；耗时表（改前 vs 改后分段）；`wc -l` 在跑 vs 留用不调用对比；光标证据图（22px 箭头 + 徽标清晰可见）。

## 三、卡点与照实说明

- CuaDriver daemon（pid 22908/22910，06:41 起）保持运行，本轮未停；CLI 提示 v0.73.1 新版，**本轮未升级**。
- 面板常被本机 Electron（造梦 AI 控制台）遮挡；整屏裁图可能裁到遮挡层。
- 独立 swift 探针无法初始化 SkyLight/CGS，SCK 滤镜起不来；遮挡态抓帧必须走 `laji-cu` 宿主进程。
- 本轮未升级 cua-driver；未碰策略层、审批、暂停/停止、逃生热键与审计。

## 四、代码账（`wc -l`，基线 9088 → 现 9250，+162）

| 文件 | 基线 | 现 | 差 | 归属 |
|---|---:|---:|---:|---|
| cdp.swift | 845 | 845 | 0 | 在跑 |
| helper.swift | 2512 | 2518 | +6 | 在跑（闸门旁路/标注）；ShadowScreen 旧类留用不调用 |
| main.swift | 286 | 286 | 0 | 在跑 |
| monitor.swift | 2829 | 2907 | +78 | 在跑（绑定态变量/几何/revision 缓存/回退主屏） |
| platform.swift | 285 | 285 | 0 | 在跑 |
| policy.swift | 740 | 740 | 0 | 在跑 |
| taskcore.swift | 1014 | 1092 | +78 | 在跑（CuaBridge/字段/换绑定/守卫旁路）；旧 allocate/move_in/壁纸留用不调用 |
| shadow.h | 57 | 57 | 0 | **留用不调用**（待第二步真删） |
| shadow.m | 520 | 520 | 0 | **留用不调用**（待第二步真删） |
| **合计** | **9088** | **9250** | **+162** | |

- 留用不调用的旧路径：`shadow.m/.h` 造屏搬窗、`helper` 内 `Shadow` 类（`enter/leave/leaveAll/recover`）、`DisplayAllocator.allocate/release*`、`GeometryGuard` 驱逐段、`decorateWallpaper` 壁纸/假 Dock、native 回灌旧实现。
- 第二步真删（helper 点击/打字、shadow.m、DisplayAllocator、驱逐、壁纸等）按指令**本轮未删**。

## 五、收尾干净态

- 任务记录停止后 tasks=0；靶进程按窗口绑定口径不随 stop 杀（只解绑），收尾统一 kill。
- 仅剩主屏一块，无虚拟屏残留；用户 Chrome 进程未动；cua daemon 保持运行。

## 六、round3 真机验收取证（2026-12-06）

- 完整回执、证据路径、耗时表、暴露问题：`docs/preview/round3-evidence/REPORT.md`。
- 逐条：零打扰 部分PASS（显示器/前台 PASS，光标坐标受环境漂移+探针点击叠加未钉住）；看得见 PASS；能操作 3/3 PASS（顺序全新实例，驱动 write AX/后端路径）；停得掉 部分PASS（Esc 停任务+归档，点外部/panic 不退任务）；手感 部分PASS（后端分段已测，端到端面板帧未测）；连点防双发 PASS（9=1+8）；两张图 PASS。
- 暴露问题待修：B1 registry 互斥锁死锁楔输入循环 + 孤儿 UI 实例降级 headless；B2 Esc 双监听疑似重复分发误停任务；B3 占用锁按 bundle 判重；B4 panic 首测异常随 B1；B5 面板延迟激活抬前。
- 结论：新任务入口已只剩 cua + 窗口绑定，到不了虚拟屏；但 `shadow` RPC 端点与 shadow.m/DisplayAllocator/native 支路代码仍保留、可被显式调用误启用，彻底封死需摘除 dispatchOp 的 shadow 支路或加硬开关。

## 七、round4 四处小修 + 四条复测（2026-12-06）

完整回执与证据：`docs/preview/round4-evidence/REPORT.md`（证据目录 `docs/preview/round4-evidence/`）。

### 改动
- **① Esc 连带停任务（行为错误，已修）**：Esc 分支去掉兜底 `stopCurrent()`，无浮层时直接吞掉；本地监听对 Esc 直接 `return nil`，Esc 只由全局监听一条路径处理。复测 Esc 后 `takeover=null`、`humanTakeover=false`、任务仍 `running`、count 1，`stopTask` 栈记录 0 次。
- **② 零打扰（已修）**：cua 点击优先 `element_token`（AX 后台命中，不 warp、不 post 鼠标 HID），像素/native 仅兜底；另修退出还原光标坐标原点翻转（NSEvent 左下 → Warp 左上，y 翻转）。紧时序闭环 PRE/POST 光标坐标一致，显示器 1 块，前台未变。
- **③ 端到端 p50 观测点（已埋点）**：`clickT0`/`frameT1`/`frameSeq`/`grabMsSamples`/`ctxCacheHits·Misses` + `monitor bench` 动作；点击补 `post_action_wait=none` 去掉默认 ~314ms 等待。实测 e2e p50 430.5ms（n=10），窗口抓帧 p50 65.5ms（n=39），ctx hits 9/misses 21。
- **④ 看门狗 + 孤儿强清 + 封 shadow（已落地）**：TaskRegistry 锁 2s `tryLock` 超时放弃并打日志，不楔死 stdin 循环；UI 锁 claim 旧 holder 存活先 SIGTERM、1s 不退再 SIGKILL 后接管，不再静默降级 headless；`dispatchOp` `case "shadow"` 直接抛 `E_DISABLED`，实测 on/noop 均拒。

### 四条复测结论
- 零打扰 **PASS**；能操作 **PASS**（field=`hello`、按钮计数命中）；停得掉 **PASS**（Esc 不退任务 / 点外部只退接管 / panic paused 1）；手感 **PASS（带说明）**（e2e p50 430.5ms，占大头为后端 token 点击 283ms；有 1 个长尾 1736.7ms 未优化）。

### 底座结论
- 运行链路只剩 **cua + 窗口绑定**，新任务入口到不了造屏；`shadow` RPC 已 `E_DISABLED` 封死。旧 shadow.m/DisplayAllocator/驱逐/壁纸/native 支路物理保留，**第二步真删本轮仍未做**。
- 代码合计 9371 行（swift 8794 + shadow.m 520 + shadow.h 57）。
