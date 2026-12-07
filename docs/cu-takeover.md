# CU KVM 接管取证报告（弹框 = 虚拟屏操作台）

- 执行时间：2026-12-05（Asia/Shanghai，苏州）
- 驱动实例：`~/.laji/cu-try.pid`，fifo `~/.laji/cu-try.fifo`
- 测试靶：`/tmp/cu-targets/CUTarget.app`（本地静态靶，不联网），靶窗已搬入独立虚拟屏
- 最近一轮：驱动 pid 44969，任务 `1efcd7e4`，靶 pid 44975，displayID 30，bounds `[-1440,0,1440,900]`；历史轮次任务号 `d6f92447` / 靶 pid 28716 仅存档。
- 边界遵守：接管期间 agent 自动动作被拒（`E_HUMAN_TAKEOVER`）；用户 Chrome 734 / 7534 未动；靶窗在虚拟屏；panic / 全局热键 / atexit 收窗通路未改。

> 说明：本轮把之前禁用的「接管」重新打开，但**不是全屏接管壳**，而是坞上方锚定的 KVM 面板——面板里看到的就是那块虚拟屏，鼠标 / 键盘事件回灌到目标。外观三条（壁纸 / 任务条 / 窗口铺满）按指令本轮挂起，见 §6 未决项。

---

## 1. 验收三条（面板侧 trace + AX 读回）

本轮验收**不**再用按靶窗 AX 中心投递的独立探针顶替；鼠标事件先落面板视图，面板自己算映射再回灌。AX 读回探针：`/tmp/axprobe.swift <pid>`。

最近一轮实例：驱动 pid 44969，任务 `1efcd7e4`，靶 pid 44975，displayID 30，bounds `[-1440,0,1440,900]`。

### 1.1 面板上点「点我」→ 靶窗口计数 +1（PASS）

- 真实左键投递到面板图片区对应按钮中心（面板全局点，事件先落 `KVMImageForwarder` / `TakeoverContentView`），面板 `mouseDown` 自己做坐标映射后再回灌 `.cghidEventTap`。
- 面板侧 trace（原样）：
  ```
  [kvm] panel mouseDown px=131.1 py=408.0 → mapped (0.111,0.284) → global (-1280.0,256.0)
  [kvm] forwarded mouseType=1 post=cghidEventTap
  ```
- **AX 读回（点击前）**：`AXStaticText cutarget-label value=按钮还没被点过`
- **AX 读回（点击后）**：`AXStaticText cutarget-label value=按钮被点了 1 次`
- 结论：**PASS**。面板映射落点与按钮中心 `(-1280.0,256.0)` 一致，按钮动作真实触发，计数 0→1。

### 1.2 面板打字 `hello` → 靶输入框出现文字（转发链路 PASS；HID 收键仍有失稳，见 §6.3）

- 面板按键出口 `postKey` 逐字符 `postToPid(takeoverPID)`，不走自动化 `type` 路径。
- 面板侧 trace（原样，5 条，来自一轮干净实测）：
  ```
  [kvm] panel keyDown chars="h" → postToPid 63498
  [kvm] panel keyDown chars="e" → postToPid 63498
  [kvm] panel keyDown chars="l" → postToPid 63498
  [kvm] panel keyDown chars="l" → postToPid 63498
  [kvm] panel keyDown chars="o" → postToPid 63498
  ```
- **AX 读回（打字后）**：`AXTextField cutarget-field value=hello`，单份、无双发。
- 结论：**面板转发链路 PASS**，`hello` 真实进入输入框，无重复字符。
- 边界（如实记录，第三轮复验）：用系统 tap 真 HID 键（`kvm-syskey.swift` 投 `.cghidEventTap`，非 `postToPid`、非 `action=type`）复验时，有一轮完整跑通（上面 5 条 trace + 单份 `hello`）；但重复起实例后多次出现按键进不到面板（无 `panel keyDown` trace、输入框为空）。根因方向：回灌给靶窗的合成鼠标把靶窗抬成前台，面板的 key / active 在竞态中被夺走；已加全局键盘兜底监听（与 Esc / 外部点击同一机制），但合成环境下仍未稳定复现收键。**真人上手这一段未在合成环境稳定跑通，列为 §6.3 未决边界。**

### 1.3 退出操作态 → 弹框关闭、agent 恢复继续跑

| 路径 | 触发 | 退出前 | 退出后 `takeover` | 退出后 `humanTakeover` | 任务状态 | 结论 |
|------|------|--------|------------------|------------------------|----------|------|
| Esc | 全局 + 本地双监听 `keyCode 53`（`handleKey`，不依赖 key window） | `1efcd7e4` | `None`，`takeVisible=false` | `False` | `running` | **PASS** |
| 点面板外 | 全局鼠标兜底监听（`addGlobalMonitor .leftMouseDown`）：点落在面板 / 弹框 frame 外 → `scrimTapped → exitTakeover` | `4bc54f1f` | `None`，`takeVisible=false` | `False` | `running` | **PASS** |

- Esc 退出后实测回包：`takeover=None`、`takeVisible=false`，任务 `running`、`humanTakeover=False`，闸门解除。
- 点面板外第三轮实测：在面板 frame 外 `(60,60)` 投真实左键，回包 `takeover=None` / `takeVisible=False` / `humanTakeover=False` / `running`。
- 如实记录：后台态 scrim 浮层窗口本身收不到首鼠（非 active app 的第一次点击被激活过程吃掉），`ScrimView.acceptsFirstMouse` 已放行、`hitTest` 面板内透传 / 外部接住，但合成环境下点击仍到不了 scrim 视图；最终由**全局鼠标兜底监听**接住外部点击退出（机制同 Esc 全局监听，不依赖本 app 前台或 scrim 命中测试）。

### 1.4 人接管闸门（沿用结论）

操作态下 agent 自动动作被拒（`E_HUMAN_TAKEOVER`），退出接管后恢复；其它任务不受影响。

---

## 2. 事件映射与回灌实现位置

源码目录：`crates/laji-tools/computer_use/monitor.swift`

| 环节 | 实现 | 位置 |
|------|------|------|
| 面板本地坐标 → 虚拟屏全局坐标 | `mappedGlobalPoint(_:)`：先按 imageView 适配矩形归一化，`fx=(pv.x-fit.minX)/fit.width`，`fy=1-fyCocoa`；`globalX=bounds.minX+fx*bounds.width`，`globalY=bounds.minY+fy*bounds.height` | `monitor.swift` `mappedGlobalPoint`（约 1443） |
| 鼠标回灌 | `takeoverMouse`：`CGEvent` 鼠标事件 → `.cghidEventTap`；置 `LAJI_MAGIC` 标记；记活动时间；跟随白点 | `takeoverMouse`（约 1472） |
| 滚轮回灌 | `takeoverScroll`：`scrollWheelEvent2Source` → `.cghidEventTap` | `takeoverScroll`（约 1486） |
| 键盘回灌 | `takeoverKey`：`keyboardEventSource`，`keyboardSetUnicodeString`，`postToPid(takeoverPID)`；修饰键 rides 在 `flags` 上 | `takeoverKey`（约 1497） |
| 修饰键 | `takeoverFlagsChanged`：记录 `takeoverFlags`，随随后鼠标 / 键盘事件 flags 投递 | `takeoverFlagsChanged`（约 1514） |
| 光标保存 / 还原 | 进接管记录 `savedMouseLocation=NSEvent.mouseLocation`；退出 `CGWarpMouseCursorPosition(savedMouseLocation)` 还原 | `enterTakeoverHooks` / `exitTakeoverHooks` |
| 刷新率 | 接管态 / 弹框态 `1.0/12`（12fps）；非操作态缩略图 1fps 按需 | `tick`（约 1341） |
| Esc 逃生 | `addLocalMonitor` + `addGlobalMonitor` 双挂，`keyCode 53` 先退接管，不依赖 key window | `installKeyMonitor` / `handleKey` |

坐标公式（按 display 算，不按主屏）：

```
globalX = displayBounds.origin.x + (panelX / panelW) * 1440
globalY = displayBounds.origin.y + (panelY / panelH) * 900
```

---

## 3. fail-open 触发条件（含本轮实测）

`checkTakeoverHealth`（`monitor.swift` `checkTakeoverHealth`）：

1. **目标 pid 不存在**（`kill(pid,0)!=0`）→ `目标没响应，已交还 agent（目标进程已退出）`，自动退出操作态。**第三轮真机复测 PASS**：杀掉靶进程后健康检查下一拍检出进程死亡，自动退出接管，日志：
   ```
   [monitor] 接管自动退出：目标没响应，已交还 agent（目标进程已退出）
   ```
   退出后 `takeover=None`、`humanTakeover=False`，任务 `running`。
2. **回灌后画面无变化**（第三轮改为区域采样 + 人类事件抑制）：
   - 采样：`sampleRGB` 走 `NSBitmapImageRep.bitmapData`，24×14 网格取点，任一通道差 >24 计为差异样本，差异率 >3% 才认画面变化并刷新 `lastImageChangeAt`（不再用整帧粗哈希 / 完全相等）。
   - 抑制：接管态内最近 **3 秒**有人类事件（`mouseDown` / `keyDown`，`noteActivity` 刷新 `lastHumanEventAt`）就暂停「画面无变化」计数；只对「post 了但完全无人操作且画面不动」的场景生效。
   - 退出条件：`takeoverPostCount >= 5 && 距上次人类事件 >3s && 距上次画面变化 >1.0s`。
   - **方向①杀靶**：见上条，PASS。
   - **方向②人操作中画面暂不动**：实测连续 6 轮（每 1.4s 一次面板点击 + 一键，约 9s），接管保持打开、**未误退**，输入框累计 `aaaaaa`；证明 3 秒抑制在持续操作期间生效。
   - 遗留（§6.2）：取帧内容差分在本环境仍偏静态，`lastImageChangeAt` 偶发不刷新；持续操作有抑制兜底，但「post 后无人操作且画面真不动」的判帧准确性待 capture 层复核。
3. **空闲超时**：`lastTakeoverActivity` 超过 **180 秒（3 分钟）**无任何事件且画面无变化 → `3 分钟无操作，自动归还控制`。阈值已从原 30s 放宽到 3 分钟，避免用户正读界面时被踢。
4. **回灌连续失败**：`recordPostFail`，800ms 内连续 3 次 post 失败 → `回灌连续失败，已归还控制`。

---

## 4. 截图证据

目录：`docs/preview/round2-E2E/`

| 文件 | 内容 |
|------|------|
| `before-main.png` | 点击前整屏：靶窗输入框占位「在这里打字」，标签 `按钮还没被点过`；面板顶栏 `dev-01 · CUTarget`、状态行 `你正在操作 · agent 已停手` |
| `after-click.png` | 点按钮后整屏：标签 `按钮被点了 1 次` |
| `panel-now.png` | 打字后整屏：靶窗输入框 `hello`，标签 `按钮被点了 1 次` |
| `panel-crop.png` | 面板 2× 裁剪：标题 / 状态行 `你正在操作 · agent 已停手` / 靶窗 `hello` 与 `按钮被点了 1 次` |
| `panel-status-row.png` | 状态行 2× 特写 |
| 旧轮证据 | `kvm-main.png` / `kvm-panel-open.png` / `kvm-panel-crop.png` / `kvm-virtual.png` / `kvm-badge-tr.png`（早期探针轮次，仅存档） |

---

## 5. 面板布局与交互约束（本轮落地）

- 面板锚定坞上方：右边界对齐坞右边界，底边距坞顶 10px；宽 `min(900, 坞.right-24)`，高 `min(宽*0.625+96, 坞.top-菜单栏-24)`；不居中、不全屏、不盖菜单栏。
- 打开即接管：`human_takeover=true`，agent 自动动作返 `E_HUMAN_TAKEOVER`；关闭即交还：`human_takeover=false`。
- 顶栏状态行：`你正在操作 · agent 已停手`；旧「接管 ⤢」按钮与 `只读预览 · 接管后才可操作` 提示已移除。
- 面板打开那一下不 activate app、不抢前台；人第一次点下面板才激活本 app 并收键盘（退出归还原前台）；点面板外立即关。
- 面板内 12px 白点跟随指示；系统光标不隐藏；退出还原接管前光标位置。

---

## 6. 未决 / 挂起项

### 6.1 【P0 候选根因】驱动静默退出（`maximizeTarget` 同类坑）

AX 先 size 后 position 铺满虚拟屏的方法接入后，驱动实例在分配虚拟屏后**静默退出、无 atexit 日志**。本轮已把调用降级为 `windowMaximized=false`，格子标「窗口未铺满」，**未假装成功**；方法保留待排查。

历史崩溃报告 `~/Library/Logs/DiagnosticReports/laji-cu-*.ips` 中一例为 `EXC_BAD_ACCESS / SIGSEGV (KERN_INVALID_ADDRESS at 0x1)`，触发线程栈顶 `TaskRegistry.start(label:app:pid:fifoPath:planTotal:) → NSLog → _dynamicContextEvaluation:patternString:`，疑似 `NSLog` 格式化串传入野 / 空对象。同类坑以前出现过（pid 8524 驱动静默退出）。**下一条主线必须先把「驱动为什么不打退出日志就消失」根因掉**，不能再靠降级绕开；需核对 `TaskRegistry.start` 内 `NSLog` 参数是否可能为 nil / 野字符串，并确认每次退出是否生成新 ips。

### 6.2 fail-open 误判与待修

- **pid 死亡退出**：已真机复测 PASS（见 §3.1）。
- **人类事件抑制**：接管态内最近 3 秒有鼠标 / 键盘操作即暂停「画面无变化」计数；连续操作约 9s 未误退，实测 PASS（见 §3.2 方向②）。
- **画面差分仍偏静态（遗留）**：靶进程存活、界面已更新（按钮计数 / 输入框文字），区域采样在本环境仍可能判不出重绘，`lastImageChangeAt` 不刷新；目前靠 3 秒人类事件抑制兜底。待修：核对 `DisplayCapture` 取帧是否真实反映靶窗重绘（截图时机 / 虚拟屏帧缓冲 / 解压路径），必要时下调差异率阈值或改内容块差分。
- **回灌连续失败分支**（800ms 内 3 次 post 失败）代码在，本轮未真机触发。
- 空闲阈值确认为 **180s（3 分钟）**，仅在无事件且画面无变化时计时。

### 6.3 面板端到端：实测结论与剩余边界

**已实测通过（面板侧 trace + AX 读回）：**

- 鼠标：面板 `mouseDown` 映射到按钮中心 `(-1280.0,256.0)`，回灌后标签 0→1（trace 见 §1.1）。坐标空间 bug 已修：`mappedGlobalPoint` 不再把点重复转到 image 局部坐标，`pv = panelPoint` 与 fit 同一坐标系。
- 外部点击关闭：面板 frame 外真实左键 → `takeover=None` / `humanTakeover=False` / `running`（见 §1.3）。
- fail-open 双方向：杀靶自动退出 PASS；持续人工操作约 9s 不误退 PASS（见 §3）。
- 本轮源码改动（`monitor.swift`）：
  - 面板首次 `mouseDown` 才激活：`activatePanelForInteraction()` 把策略切 `.regular`、`NSApp.activate(ignoringOtherApps:)`、`orderFrontRegardless` + `makeKeyAndOrderFront`；每次面板交互重新收回 key；退出接管还原 `.accessory` 并把前台还给进入前记录的 `savedFrontmost`。打开弹框那一下不抢前台。
  - 接管面板去掉 `.nonactivatingPanel`、`becomesKeyOnlyIfNeeded=false`（实测非激活面板在后台态拿不到 key，这是收不到键的直接原因）；`canBecomeKey=true`。
  - 去双发：删除视图侧 `keyDown/keyUp` 转发，只留本地监听单链路；全局监听兜底 Esc、外部点击、接管态普通键转发。
  - `ScrimView.acceptsFirstMouse=true`；scrim `.statusBar`、全屏 frame、`ignoresMouseEvents` 默认 false；`hitTest` 面板 / 弹框 frame 内返回 nil 透传。
  - 打开后 300ms 内忽略点击，防止开弹框那一下 mouseUp 误触发外部关闭。

**剩余边界（合成环境未稳定跑通，需真实上手 / 前台化复验）：**

1. **真人 HID 键进面板仍失稳**：一轮干净实测跑通（5 条 `panel keyDown` trace + 单份 `hello`），重复起实例后多次按键进不到面板（无 trace、输入框空）。根因方向：回灌给靶窗的合成鼠标把靶窗抬成前台，面板 key / active 在竞态中被夺走；已加全局键盘兜底监听，但合成环境下未稳定复现收键。`postKey → postToPid` 转发链路本身已验证。
2. **scrim 视图本身收不到首鼠**：后台非 active app 的第一次点击被激活过程吃掉；`acceptsFirstMouse` 已放行但合成环境点击仍到不了 scrim 视图，外部关闭目前由全局鼠标兜底监听完成。真实上手（面板前置）后需复验 scrim 命中路径。
3. **鼠标 up 回灌 trace 不全**：本轮只稳定抓到 `mouseType=1`(down) 的转发 trace；up 事件在合成路由下未走面板 `mouseUp` 回调。按钮计数已生效，完整 down/up 面板链路待复验。
4. 早期按 AX 中心投递的探针结果只证明同款 CGEvent API 能送达靶窗，**不算面板端到端通过**；本节结论以面板侧 trace + AX 读回为准。

### 6.4 其它挂起 / 临时项

- **临时诊断日志**：`DisplayCapture.image` 内 `[capture]` 像素统计 NSLog 为临时诊断，闭环后待清理。
- 缩略图保真（发灰发暗）仍待在渲染层复核；坞格子已改 `layer.contents` 直出，面板大图待同样处理。
- 外观三条（壁纸真壁纸图 / 底部任务条替换假 Dock / 窗口铺满）按指令挂起。

### 6.5 面板侧 trace（第三轮实测）

鼠标（§1.1 同款，按钮中心）：

```
[kvm] panel mouseDown px=131.1 py=408.0 → mapped (0.111,0.284) → global (-1280.0,256.0)
[kvm] forwarded mouseType=1 post=cghidEventTap
```

键盘（一轮干净实测，靶 pid 63498）：

```
[kvm] panel keyDown chars="h" → postToPid 63498
[kvm] panel keyDown chars="e" → postToPid 63498
[kvm] panel keyDown chars="l" → postToPid 63498
[kvm] panel keyDown chars="l" → postToPid 63498
[kvm] panel keyDown chars="o" → postToPid 63498
```


---

## 7. 光标 P0：面板不再把系统光标弄没

### 7.1 根因

`NSCursor` 的隐藏计数是**登录会话级全局**的。旧代码在收窗 / panic 路径只调 `NSCursor.unhide()` 而对应路径并不 `hide()`，会把计数减成负数；进程退出也不一定自己复位。叠加历史上调过 `NSCursor.hide()` 的版本（pid 8524 / 19031 那几次退出），计数被弄歪，表现为「点进弹框鼠标就没了」。

### 7.2 代码改动（本轮，一条不多做）

| 改动 | 位置 |
|------|------|
| 删除 `teardownPanels()` 里的 `NSCursor.unhide()` | `monitor.swift` `teardownPanels` |
| 删除 panic 路径里的 `NSCursor.unhide()` | `monitor.swift` panic 收窗段 |
| 缩略图 `CellView.resetCursorRects()` 的 `.pointingHand` 光标矩形整体删除 | `monitor.swift` `CellView` |
| 通用按钮 `HitView` 的 `.pointingHand` 光标矩形与未用字段 `dragCursor` 删除 | `helper.swift` `HitView` |
| 面板全程不 hide / unhide / `NSCursor.set()` / 不设 cursorRect；12px 代理白点与系统光标并存 | `monitor.swift` `KVMImageForwarder` / `enterTakeoverHooks` |
| 自检字段 `cursor_visible` 进 `monitor status` 回包 | `monitor.swift` `statusSnapshot`；读取封装 `cu_cursor_is_visible()`（`shadow.m` / `shadow.h`） |

> 保留：`ResizeGrip` 的 `resizeLeftRight` 是合法缩放抓手光标，不动；`taskcore.swift` 里的 `hide()/unhide()` 是徽标面板与 `NSRunningApplication.unhide()`，与光标无关。

### 7.3 自检结果（最终二进制，实例 pid 34104，任务 04429c66）

`monitor status` 回包 `cursor_visible`；基线 1 次 + 连开连关 10 轮、每轮进 / 出各读 1 次，共 21 个值，**全部 `True`**：

```
baseline            : cursor= True  takeover= None        takeVisible= False
cycle  1 enter     : cursor= True  takeover= 04429c66   takeVisible= True
cycle  1 exit      : cursor= True  takeover= None        takeVisible= False
cycle  2 enter     : cursor= True  takeover= 04429c66   takeVisible= True
cycle  2 exit      : cursor= True  takeover= None        takeVisible= False
cycle  3 enter     : cursor= True  takeover= 04429c66   takeVisible= True
cycle  3 exit      : cursor= True  takeover= None        takeVisible= False
cycle  4 enter     : cursor= True  takeover= 04429c66   takeVisible= True
cycle  4 exit      : cursor= True  takeover= None        takeVisible= False
cycle  5 enter     : cursor= True  takeover= 04429c66   takeVisible= True
cycle  5 exit      : cursor= True  takeover= None        takeVisible= False
cycle  6 enter     : cursor= True  takeover= 04429c66   takeVisible= True
cycle  6 exit      : cursor= True  takeover= None        takeVisible= False
cycle  7 enter     : cursor= True  takeover= 04429c66   takeVisible= True
cycle  7 exit      : cursor= True  takeover= None        takeVisible= False
cycle  8 enter     : cursor= True  takeover= 04429c66   takeVisible= True
cycle  8 exit      : cursor= True  takeover= None        takeVisible= False
cycle  9 enter     : cursor= True  takeover= 04429c66   takeVisible= True
cycle  9 exit      : cursor= True  takeover= None        takeVisible= False
cycle 10 enter     : cursor= True  takeover= 04429c66   takeVisible= True
cycle 10 exit      : cursor= True  takeover= None        takeVisible= False
```

进接管 / 退接管各断言一次：均 `cursor_visible=true`，且接管 `04429c66` 进入、退出后 `takeover=None`。

### 7.4 自检 API 限制（如实说明）

`CGCursorIsVisible()` 在当前 SDK 被标 `macos(10.3,10.9)` 不可用；链接 CoreGraphics 后符号可 dlsym 解析，但该 API 已废弃、**返回值会抖动**：同一会话几秒内先后读到 `visible=0` 与 `visible=1`，不能当作隐藏计数的强读。`cu_cursor_is_visible()`（`shadow.m` / `shadow.h`）用 dlsym 兜底：符号在就读返回值，缺失时返回 `1`（中性）。

因此这 21 个 `True` 只是采集时刻的旁路读数，**强保证来自源码审计**：全仓已无 `NSCursor.hide()` / `unhide()` / `set()` / 光标矩形改动（除保留的缩放抓手）；`cursor_visible` 字段不构成对隐藏计数的可靠断言。历史轮次可能已把旧会话的计数弄歪，若当前仍看不见光标，按 §7.5 注销重登复位。

### 7.5 给用户的光标恢复办法

如果之前已经被弄歪、当前仍然看不见光标：

1. 先 `killall laji-cu` 退出驱动实例；
2. 光标还不回来就**注销并重新登录**（隐藏计数是登录会话级的，进程退出不一定复位）。

### 7.6 证据截图（`docs/preview/round2-E2E/`）

| 文件 | 内容 |
|------|------|
| `cursor-main.png` | 主屏 1920×1080 整图，接管态面板贴坞上方右对齐 |
| `cursor-panel.png` | 面板局部裁剪，靶窗初始态（占位「在这里打字」、按钮「点我」、标签「按钮还没被点过」） |
| `cursor-status-row.png` | 顶栏状态行 2× 特写：`你正在操作 · agent 已停手` |

> 注：`screencapture` 默认不把系统光标画进取帧图，截图里看不到箭头属正常；光标可见性以 `cursor_visible=true` 与源码审计为准，不据此声称截图里有箭头。

---

## 8. 回灌后端 A/B：native（手搓 CGEvent）vs CuaDriver（现成驱动）

### 8.1 背景与开关

用户问「还是我们自己写的吗？能不能用别人家现成的」。本机已装 `CuaDriver.app` 0.70.5（trycua/cua，MIT），TCC 两项权限已授，daemon 常驻（用户进程，本轮未停、未再起第二个 `serve`）。

- 二进制：`/Applications/CuaDriver.app/Contents/MacOS/cua-driver`（不在 PATH）；socket `~/Library/Caches/cua-driver/cua-driver.sock`。
- CLI：`cua-driver call <tool> '<json>'`；`list-tools` / `describe <tool>` 为顶层子命令。
- 开关：环境变量 `LAJI_CU_INPUT=cua|native`，**默认 native**；现有手搓实现一行未删，cua 支路失败 / daemon 不可用时 fail-open 回落 native 并记一次失败计数。
- 改动仅在 `crates/laji-tools/computer_use/monitor.swift`；坞外观、策略层、其他 T1 项未碰。

### 8.2 已核对的 CUA 工具面（`describe` 现取，非照字段猜）

`click` / `double_click` / `right_click` / `drag` / `scroll` / `press_key` / `hotkey` / `type_text` / `set_value` / `get_window_state` / `launch_app` / `list_windows` / `get_desktop_state` / `run_steps`。

- `click`：优先 `element_token`（AX 路径，后台 / 最小化 / 跨 Space 都可点，不动光标不抢焦点）；`x,y` 为窗口局部截图像素，仅用于 AX 树外的自绘 / 视频面。`button` 默认 left；`action` 默认 press。
- `type_text`：走 `AXSetAttribute(kAXSelectedText)`，**不是合成按键**——正好绕开 native 路「回灌鼠标把靶窗抬前台、抢走 key」的根因。
- 坐标 / 上下文：必须先 `list_windows` 取当前 `window_id`（CGWindowID 每次快照会变），再 `get_window_state` 取 AX 元素表；元素 `frame` 是全局 CG 坐标，`element_token` 绑定本次快照与 `session:"laji"`。

### 8.3 三条回执（cua 支路，AX 读回原文）

**① 点按钮**（面板点「点我」，全局 `(-1280.0,256.0)`）

- 初始 AX 标签：`按钮还没被点过`
- 回执 trace：`cua click pid=… global=(-1280.0,256.0) token=s…:2 ok=true`（route `accessibility`，delivery `background`）
- 点后 AX 标签：`按钮被点了 1 次`

**② 打字**（面板打 `hello`，`type_text` 批量下发，防抖 0.12s）

- 输入框占位：`在这里打字`；打后 AX `value=hello`。
- 连起 **3 个全新实例**各打一次，3/3 均为 `value=hello`（cycle1/2/3 靶 pid 17305 / 17693 / 18108）。
- trace：`cua type_text "hello" ok=true`。

**③ 交还**（release / 点面板外）

- 状态回包：`takeover=None`、`takeVisible=False`、`running=1`（坞从「你正在操作」回到「在跑」）。

### 8.4 端到端耗时对照（同机同时段，各 ≥3 次，p50）

| 后端 | 样本（ms） | p50 | 备注 |
|------|-----------|-----|------|
| native（CGEvent post 级） | 0.0 / 11.2 / 16.4 | **11.2** | 异步 post 到 HID tap，返回即计时；不代表 AX 已生效 |
| cua（daemon RPC 往返） | 1472.0 / 872.3 / 938.1 | **938.1** | 同步等到 daemon 回执；含上下文刷新 + 点击 RPC |

cua 分段归因（单次点击，`cuaCall` 逐调用计时）：

| 调用 | 样本（ms） | 说明 |
|------|-----------|------|
| `list_windows` | 67.9 / 68.1 / 68.3 | 取当前 window_id |
| `get_window_state` | 68.0 / 133.9 / 200.0 | 取 AX 元素快照 |
| `click`（AXPress） | 588 / 595 / 599（手动 CLI 复测）；Swift 内 666.7 / 1066.8 | 大头：click RPC 内部等待 / 核验约 0.59s |

> 口径提醒：两路计时口径不完全对等——native 是异步事件 post 返回即停，cua 是同步 RPC 等到 daemon 回执；上表 cua 的 0.94s p50 主要花在 click 内部等待与每次 CLI 进程拉起，不是 AX 动作本身。native 的不稳不在速度，而在抬窗抢焦点后事件丢、重复点击命中率低（单实例三连点只有首击落地）。

### 8.5 证据文件（`docs/preview/round2-E2E/`）

| 文件 | 内容 |
|------|------|
| `cu-ab-trace-cua.txt` | cua 支路 trace：`list_windows` / `get_window_state` / `click` / `type_text` 逐调用计时与 `ok=` 回执 |
| `cu-ab-trace-native.txt` | native 支路 trace：`postToPid` 逐字符 + `forwarded … cghidEventTap` |
| `panel-cua-ab.png` | 靶窗回执截图：输入框 `hello`、标签 `按钮被点了 1 次`（KVM 面板窗背板在主空间为空白，属已知渲染层挂起项，故截靶窗作回执证据） |

### 8.6 结论：**切**（以 CuaDriver 为默认回灌后端，native 保留为 fail-open 兜底）

- **赢在稳定性**：cua 走后台 AX 路径，不抬窗、不抢焦点、不动真鼠标；打字用 `AXSetAttribute` 绕开 native 抢 key 根因；3/3 打字稳定、点击落地。native 在重复点击后失焦丢事件，正是本轮要解决的痛点。
- **代价**：每次动作同步 RPC，点击 p50 ≈ 0.94s、`type_text` ≈ 0.67s，比 native 的 post 级毫秒级慢；AX 树外的自绘 / 视频面仍需像素路径兜底，个别元素 token 命中不到时回落像素点。
- **保留 native**：作为 daemon 不在 / 调用超时的 fail-open 退路，不删现有实现；`LAJI_CU_INPUT=native` 可随时切回。
- 待办：① 压测连续打字的追加 / 替换语义（当前空框写入 `hello` 已验，重复输入是否追加未验）；② 像素路径在缺 `capture_id` 时的命中率；③ click RPC 内部 0.59s 等待可否用 `set_value` / 直连 AX 动作裁剪。

---

## 9. 取景改造：从「整屏」改为「按目标窗口」

### 9.1 问题
旧面板照整块 1440×900 虚拟屏，目标窗自己只有 640×452，塞进面板后白窗仅占宽 ~44%、高 ~50%，四周大片深色是虚拟屏桌面。不是渲染问题，是取景范围错了。

### 9.2 改动（`monitor.swift` / `taskcore.swift`）
- **取景矩形**：目标窗 bounds 向外扩 24px 留白（阴影 / 边缘手势位），再裁回屏内；面板图与坞缩略图同源这一裁剪图。
- **上沿 clamp**：取景矩形上边界 clamp 到该屏 visibleFrame 上沿（菜单栏下沿，菜单栏高 26px）；下 / 左 / 右仍按屏内裁。避免窗口 y 偏低时外扩 24px 压进菜单栏、把半条 app 名文字带进图区。`DisplayCapture.cropRect(win:displayBounds:inset:)` 单一实现，`crop(_:)` 与 `takeoverFrame()` 两处复用。
- **等比缩放居中**：imageView 保持 `scaleProportionallyUpOrDown`，不用 `scaleAxesIndependently` 硬拉；不写死坐标。
- **无窗口回落**：任务刚起、窗口未出来时回落整屏 + 占位文字，不显示空屏。
- **坐标映射改窗口局部**：`mappedTakeoverPoint` 由「面板 → 整屏全局」改为「面板 → 窗口局部」；native 路在 post 前加窗口 origin 偏移，cua 路直接吃窗口局部 `x,y`。窗口几何走 200ms 缓存（复用既有缓存模式，未新增轮询）。
- **`maximizeTarget`**：已由窗口取景取代，短路为 `return false` 并标注「勿再启用」。其历史触发驱动静默退出的根因仍列为 P0 候选，未当它消失（见 §7.4 / 挂起项）。

### 9.3 实测占比（像素量测，面板图区 820×547）
改后面板白窗包围盒 764×547：**宽 93.2%、高 100.0%**（验收门槛 ≥85% / ≥75%），四周仅剩一圈留白。上沿 clamp 后图区顶部不再出现半条菜单栏 app 名，标题栏三色圆点 + 窗口标题为图区最上沿。

### 9.4 映射回归（两路各跑一次）
窗口 640×452，全局 origin `(-1420, 40)`。

| 落点 | 期望窗口局部 | native 读回 | cua 读回 | 靶窗反应 |
|------|-------------|-------------|----------|----------|
| 按钮中心 `(-1280,256)` | `(140, 216)` | `(140.0, 216.0)` ✓ | `(140.0, 216.0)` ✓ | 标签 `按钮还没被点过` → `按钮被点了 1 次`（cua token `:2` ok=true） |
| 左上角 `(-1392,64)` | `(28, 24)` | `(28.0, 24.0)` ✓ | `(28.0, 24.0)` ✓ | 空白区，无 AX 反应（落点正确即可） |
| 右下角 `(-808,468)` | `(612, 428)` | `(612.0, 428.0)` ✓ | `(612.0, 428.0)` ✓ | 空白区，无 AX 反应（落点正确即可） |

上沿 clamp 改动后重跑按钮点复核：面板点 `(210,308)` → 窗口局部 `(107.0,221.6)` → 全局 `(-1313.0,261.6)`；native `forwarded post=cghidEventTap`，cua `cua click ... token=:2 ok=true ms≈1.4s`，两路靶窗标签均 `按钮还没被点过` → `按钮被点了 1 次`。

### 9.5 遗留与说明
- **坞缩略图黑块（本轮已修）**：上一轮把 `NSImageView` 换成 `layer.contents` 直出，本意治「发灰」，在本机反而渲染成全黑。按清单逐项排查后退路切回 `NSImageView.image = NSImage(cgImage:)`，与面板大图同一套已验证渲染路径，格子随即显示窗口白底主体 + 标题栏三色圆点，与面板同源同帧。根因结论：**`layer.contents` 直出在本机 layer-backed `NSImageView` 上未被合成（全黑）；不是 contents 为 nil、也不是上层遮罩**——`NSImageView.image` 一赋值即显示。`layer.contentsScale / gravity / contentsRect` 未再动；缩略图发灰渲染层复核仍挂起（#9）。
- 截图证据：`crop-panel-after.png`（改后面板，顶部无半条菜单栏）、`crop-dock-after.png`（坞格可见窗口）、`crop-before-after.png`（改前 / 改后并排）。


