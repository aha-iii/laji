# laji-cu 第二轮改造（part-R）真机验收报告

> 范围：只改 `crates/laji-tools/computer_use/helper.swift`（`main.swift` 未改，`cdp.swift` / `shadow.m/h` / `scripts/` / `docs/cu-test-report.md` 未动）。
> 产物二进制：`/tmp/cu-r2/R/laji-cu`；自有 FIFO：`/tmp/cu-in-R`；自有驱动实例与自建靶，未触碰豆包（pid 32155）、用户自有 `laji-cu`（pid 59372）。
> 证据快照：`docs/preview/round2-R/`（靶日志、driver 回包日志、影子屏窗口裁剪截图、隐藏回退全屏截图）。

## 0. 一句话结论

**P0-1 输入路由与 P0-2 信号退出均已落地并真机验证：目标解析不再退化前台、键盘走定向投递并回读校验、前台需求路径默认拒绝并给原因码、headless 三信号 26–138ms 内退出且影子屏回搬干净；影子屏内 20/20 AXPress 命中，影子屏内窗口裁剪截图与 ax 坐标点击均可用。** 本轮另修掉两处隔离闸口顺序 bug（cursor 先探测后查前台、activate 策略被影子屏分支绕过）。残留受限项见第 3 节（无 bundle 进程按窗口标题查不到、direct 对非 key 字段可能不落字、无 bundle 靶抬不起前台）。

### 环境与基线

| 项 | 值 |
| --- | --- |
| 系统 | macOS 27.2.1（arm64） |
| 驱动实例 | 自有 headless（`LAJI_CU_UI=0`），本轮复测多轮起停，收尾已全部退出 |
| 自建靶 | `target-kb` 标题「CU R」，影子屏内 pid 76759（本轮复测）；日志 `/tmp/cu-R-target.log` |
| 辅助功能 / 屏幕录制 | `ax_trusted=true`，`screen_capture=true`，`input_tap=true` |
| 并行干扰 | 同机有 C 组 CDP 实例、Cua Driver、多个 Chrome/TextEdit/Zaomeng 窗口；前台在豆包 / 文本编辑 / Chrome 间切换。无法归因的光标/焦点位移记「不可归因」，未硬判 bug |
| 暂停状态 | 测试期间 `paused` 多次为 true；后台 AX 路径按既有 `backgroundOK` 口径放行，需要盖前台的用例带 `force=true` |

### 实测显示器布局（实时枚举，不写死坐标）

本轮用 `CGGetActiveDisplayList` 实时枚举，**没有**把任何虚拟屏坐标写进代码或脚本：

```swift
var n: UInt32 = 0
CGGetActiveDisplayList(0, nil, &n)
var ids = [CGDirectDisplayID](repeating: 0, count: Int(n))
CGGetActiveDisplayList(n, &ids, &n)
for id in ids.prefix(Int(n)) { let b = CGDisplayBounds(id) /* b.origin / b.size */ }
```

- 基线（无影子屏）实测：`display 4 bounds=(0,0,1920,1080) main=true`，**只有主屏一块**。
- 测试中自建影子屏：`display 82 bounds=(-1440,0,1440,900) main=false`（另两轮为 83 / 84）；退出后销毁，最终枚举只剩 `display 4`。
- 历史上观测到的虚拟屏位置 `(0,-1060)` / `(-1440,0)` 均不固定；代码与测试脚本不假设其坐标，一律按实时 `CGDisplayBounds` 判定。

### 隔离口径（本轮硬约束）

驱动**不主动** `activate` / `bringFront` / 抬窗 / 移动真实光标。需要全局前台的路径（`via=cursor` 坐标点、HID 键盘/按键/滚动、`keyboard_policy=activate`）在目标非前台时**默认拒绝**，返回原因码，不偷偷点到遮挡窗口。唯一显式激活入口是 `focus`/`activate` 动作本身。

---

## 1. 逐项验收

### V1 只给 pid 的后台靶收到键盘事件（direct 定向投递）

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| V1-1 | 键盘·pid | 影子屏内元素级 direct 投递到靶 TextField（index 1），回读校验 | `{"op":"write","pid":76759,"action":"type","index":1,"text":"ab","force":true}` | `ok:true, via:"pid", verified:true, typed:2, value_after:"ab", target:"s2:1"`；靶日志 `textChanged value=a` → `textChanged value=ab`（`docs/preview/round2-R/target.log`） | — | 无（未抢前台、未挪光标） | PASS |
| V1-2 | 键盘·pid | （前轮旧靶）无句柄 direct 投递（读聚焦元素回读） | `{"op":"write","pid":62781,"action":"type","text":"xy","force":true}` | `ok:true, via:"pid", verified:true, typed:1, value_after:"abx"`；复测字段终值 `abxy`；前台前后均为文本编辑 69836，未变 | 70 | 无 | PASS*（见 L2：轮询窗口内只提交了 1 个字符，`typed` 是回读时刻的下界限） |
| V1-3 | 键盘·边界 | （前轮旧靶 55923）direct 投递 3 字符，字段未落 | `{"op":"write","pid":55923,"action":"type","text":"R2d","force":true}` | `ok:false, code:"type_unverified"`；靶日志仍收到 `keyDown code=0 chars=R/2/d` 三条；回读无新增，**未虚报 typed** | 91 | 无 | PASS*（进程收到事件，但非 key 窗口/字段不提交；按口径报错并给建议，未打到前台） |

**说明**：`direct`（默认）走 `postToPid` 定向投递，不换前台、不打断用户输入。事件落到目标进程当前 first responder——字段则记 `textChanged`，普通视图则记 `keyDown`。`activate` 策略在目标非前台时按隔离口径拒绝（见 V4-3）。

### V2 遮挡场景 `via=cursor`：要么已是前台命中，要么明确报错，禁止「ok 但靶没反应」

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| V2-1 | 点击·cursor | 靶非前台（前台豆包 32155），cursor 点影子屏内按钮坐标 | `{"op":"write","pid":76759,"action":"click_at","x":-1240,"y":372,"via":"cursor","force":true}` | `ok:false, code:"target_not_frontmost"`：「via=cursor 要移动真实光标…驱动不主动抬窗/抢前台：先单独发 focus，或改用 via=ax / index」；靶日志无 `mouseDown`/`mouseUp`；前台未变 | — | 无（未挪光标） | PASS |
| V2-2 | 点击·ax·影子屏 | 影子屏内按按钮真实 AX 中心 `(-1240,372)` 走 `via=ax` | `{"op":"write","pid":76759,"action":"click_at","x":-1240,"y":372,"via":"ax","force":true}` | `ok:true, via:"ax", at:[-1240,372]`；靶日志 `buttonPressed` 25 → 26 | — | 无 | PASS |
| V2-3 | 点击·AXPress | 元素句柄 AXPress（不依赖坐标/前台） | `{"op":"write","pid":76759,"action":"click","index":2,"force":true}` | `ok:true, via:"axpress", target:"s2:2"`；靶日志 `buttonPressed value=ab` | — | 无 | PASS |
| V2-4 | 点击·ax·旧离屏靶 | （前轮）隐藏离屏窗口位置命中 | `{"op":"write","pid":55923,"action":"click_at","x":260,"y":760,"via":"ax"}` | `ok:false, code:"ax_press_failed"`；靶无鼠标事件 | 74 | 无 | PASS*（隐藏离屏窗口位置命中失败，如实报错；见 L1） |

### V3 同一请求连发 20 次，结果一致

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| V3-1 | 一致性 | 影子屏内连发 20 次 AXPress（index 2，RBTN） | 同 V2-3，id 401…420 | **20/20 `ok:true`，20 条全部 `via:"axpress"`，落点一致**；靶日志 `buttonPressed` +20 | 端到端（含 send.sh/fifo 轮询包装）min 135 / **p50 153** / p95 252 / max 610；靶事件间隔约 180ms/次 | 无 | PASS |

> 耗时口径：本轮 p50 153ms 含 shell 启动 + fifo 写入 + 20ms 粒度轮询的包装开销，不等于 AX 动作本身耗时；前轮旧二进制 100 连打测得驱动侧 p50 27ms（见 V6-1 备注）。包装开销不可归因到驱动。

### V4 只给 pid、目标非前台时，字绝不落到前台应用

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| V4-1 | 路由·不串台 | direct 投递前后台 pid 对照 | 同 V1-1 | 投递前后台均为豆包 32155，未变；靶进程收到事件，前台文稿未被写入 | — | 无 | PASS |
| V4-2 | 路由·死 pid | 不存在的 pid 必须报错，不退前台 | `{"op":"get_app","pid":999999}` | `ok:false, code:"target_not_found"`：「目标 pid 999999 已不在运行（kill(pid,0) 失败）」 | — | 无 | PASS |
| V4-3 | 隔离·activate | `keyboard_policy=activate` 对非前台靶 | `{"op":"write","pid":76759,"action":"type","text":"x","keyboard_policy":"activate","force":true}` | `ok:false, code:"activate_rejected_isolation"`：「按工作区隔离口径，驱动不主动 activate/抢前台…先用显式 focus，或用默认 direct」 | — | 无 | PASS |
| V4-4 | 隔离·scroll | 非前台靶上滚 HID 滚轮 | `{"op":"write","pid":76759,"action":"scroll","dy":-300,"force":true}` | `ok:false, code:"target_not_frontmost"`；靶日志无 `scroll` 行 | — | 无 | PASS |

### V5 `findApp` 放开后，无 bundle 进程在 get_app / read / screenshot 可用

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| V5-1 | 枚举·pid | get_app 按 pid 查无 bundle 靶 | `{"op":"get_app","pid":76759}` | `ok:true, pid:76759, name:"target-kb", bundle:"", frontmost:false, window_count:1`；窗口标题 `CU R`、影子屏内 `-1420,40,420×452` | — | 无 | PASS |
| V5-2 | 读树·pid | read 按 pid 读控件树 | `{"op":"read","pid":76759}` | `ok:true, pid:76759, snapshot:s2, rows:7`：`[1] TextField`、`[2] Button "RBTN"`；非前台应用 | — | 无 | PASS |
| V5-3 | 截图·pid·影子屏 | screenshot 按 pid（影子屏内窗口） | `{"op":"screenshot","pid":76759}` | `ok:true, pid:76759, app:"target-kb", window:42206, bytes:12131`；**窗口号匹配成功，按窗裁剪**（`docs/preview/round2-R/screenshot-shadow-window.png`，字段 `ab` + RBTN + 标题 CU R） | — | 无 | PASS |
| V5-4 | 截图·pid·旧隐藏靶 | （前轮）隐藏离屏窗口截图 | `{"op":"screenshot","pid":55923}` | `ok:true, pid:55923, window:0, bytes:606259`；隐藏窗口不在 on-screen CGWindowList，**回退全屏截屏**（`screenshot-hidden-fallback.png`） | 250 | 无 | PASS*（隐藏离屏时窗口裁剪不可用，见 L1） |
| V5-5 | 枚举·放开 | list_apps 是否包含无 bundle 进程 | `{"op":"list_apps"}` | 列表内含 `pid:76759, name:target-kb, bundle:""`（前轮 count 69） | 31 | 无 | PASS |

### V6 回归：AX 连打 + 影子屏 on/off

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| V6-1 | 压测·AX | （前轮旧二进制）连发 100 次 AXPress | 同 V2-3，id 401…500 | **100/100 `ok:true`，0 失败**；靶日志 `buttonPressed` 20 → 120（+100）；驱动侧 min 23 / **p50 27** / p95 31 / max 56 | — | 无 | PASS（p50 <150ms 丝滑档） |
| V6-2 | 影子·on | 靶搬进自建影子屏 | `{"op":"shadow","action":"on","app":"76759"}` | `ok:true, shadow:true, display:82, restore_to:[300,328,420,452], bounds:[-1440,0,1440,900]` | — | 无 | PASS |
| V6-3 | 影子·off | 搬回原位 | `{"op":"shadow","action":"off","app":"76759"}` | `ok:true, shadow:false, restored_to:[300,328,420,452], display:0`；状态文件 `laji-cu-shadow.json` 不存在 | — | 无 | PASS |
| V6-4 | 影子·状态 | on 后状态文件落盘，off / 退出后清除 | 比对临时目录 | on 时状态文件存在；off、三信号退出后均不存在；`displayID` 归零，不把显示 id 缓存到状态文件 | — | 无 | PASS |

### V7 退出：SIGTERM/SIGINT/SIGHUP 1 秒内退出，影子屏无残留

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| V7-1 | 生命周期 | 影子屏内有靶时 `kill -TERM` | `kill -TERM <driver>`（靶已 shadow on） | 进程消失；状态文件清除；靶窗回搬 `[300,328,420,452]`；枚举只剩主屏 | **26** | 无 | PASS |
| V7-2 | 生命周期 | `kill -INT` | `kill -INT <driver>` | 进程消失，状态文件清除，无残留驱动实例 | **31** | 无 | PASS |
| V7-3 | 生命周期 | `kill -HUP` | `kill -HUP <driver>` | 进程消失，状态文件清除；退出后枚举只剩主屏 | **138** | 无 | PASS（<1s；HUP 首轮派发偏慢，见备注） |

> 三信号共用同一套独立队列 `DispatchSourceSignal`：headless 主线程卡在 `readLine()`，信号源挂独立串行队列才能在阻塞读循环之外被派发；handler 执行 `Shadow.shared.leaveAll(save:true)` 后 `exit(0)`。GUI 模式行为不变（主线程仍跑 `app.run()`）。
> HUP 138ms 仍在 1s 红线内；高于 INT/TERM 的原因未进一步归因（信号队列首次派发 + 影子屏回搬混合耗时），未硬判 bug。

---

## 2. 补充异常路径（回归不崩）

| # | 用例 | 请求 | 返回 | 结论 |
| --- | --- | --- | --- | --- |
| X1 | 非法 op | `{"op":"nope"}` | `ok:false, error:"不认识的 op nope。可用：status / list_apps / get_app / read / write / screenshot / shadow / cdp / resume"` | PASS |
| X2 | 非法 JSON | `not json`（裸行） | `ok:false, id:0, error:"请求不是合法 JSON：not json"`，进程未退出 | PASS |
| X3 | set_value | （前轮旧靶）元素级 AX 设值 | `{"op":"write","pid":62781,"action":"set_value","index":1,"text":"R2set"}` → 复测 read 字段 `value="R2set"` | PASS |
| X4 | focus·pid | 只给 pid 激活靶 | `{"op":"write","pid":76759,"action":"focus","force":true}` | `ok:true, pid:76759, app:"target-kb", frontmost:false`；回包如实上报前台状态，未谎报已聚焦 | PASS*（见 L3） |

---

## 3. 失败 / 受限项单列

### L1 隐藏离屏窗口不支持坐标点击，截图只能回退全屏；影子屏内两者可用（P2，环境边界）

- **最小复现**：靶窗隐藏/离屏后，`click_at via=ax` 传按钮坐标；`screenshot pid=<靶>`。
- **期望**：位置命中靶元素；按窗口号裁剪靶窗。
- **实际**：隐藏离屏窗口不在 on-screen CGWindowList，`AXUIElementCopyElementAtPosition` 命不中（`ax_press_failed`），窗口号拿不到，`window=0` 回退全屏截屏。
- **对照（影子屏内）**：靶在自建影子屏内时，窗口在 on-screen 列表，ax 坐标点击按真实 AX 中心命中（V2-2），截图按窗裁剪成功（V5-3）。
- **可能原因**：位置命中与窗口枚举都依赖窗口在某块活动显示区可见；AXPress 元素路径不依赖坐标，始终可命中。
- **影响面**：隐藏离屏靶只能走元素句柄（index/name）+ AXPress；坐标类用例必须把靶放进影子屏，不能摆回主屏。
- **优先级**：P2。属预期边界，未把窗口搬回主屏迁就用例。

### L2 direct 投递到非 key 字段可能不落字，`typed` 为回读时刻下界限（P1 边界）

- **最小复现**：靶窗口非 key、字段非 first responder 时 `type`（无句柄）。
- **期望**：字符全部进入字段并如实计数。
- **实际**：`postToPid` 把事件投到目标进程，但提交到字段依赖该窗口/字段是 key window + first responder；不满足时字段不提交，回读判 `type_unverified` 报错。轮询回读窗口 400ms，慢提交会少计 `typed`（V1-2 轮询时刻 `typed:1`，终值 2 字符）。
- **可能原因**：后台进程不接收全局键盘焦点；`postToPid` 是进程级投递，不保证落到具体控件。
- **影响面**：后台文字写入需先 `focus` 切前台（隔离口径下由调用方显式发起），或目标本就在前台。
- **优先级**：P1（边界，非阻断主链路；前台场景走 activate/HID 路径）。

### L3 无 bundle shell 靶在本环境无法被 activate 抬到前台（P1 环境限制）

- **最小复现**：对 shell 直起的 `target-kb` 调 `focus` / `activate`，或 `System Events set frontmost`。
- **期望**：靶到前台。
- **实际**：`activate()` 返回成功但前台仍是当前应用；探针复测 bundle 应用（TextEdit）可被抬起，无 bundle 靶抬不起。`focus` 回包 `frontmost:false` 如实上报。
- **可能原因**：无 bundle 进程由后台 shell 拉起，窗口服务器/会话不授予其前台激活资格；与本轮代码无关。
- **影响面**：无 bundle 靶只能走后台 AXPress / direct 直投；需要前台的动作按隔离口径拒绝。
- **优先级**：P1（环境限制）。

### L4 无 bundle 进程按窗口标题查不到，只能按 pid 或进程名匹配（P2）

- **最小复现**：`get_app app:"CU R"`（窗口标题）。
- **期望**：按标题命中。
- **实际**：`target_not_found`；NSWorkspace 的 `localizedName` 是可执行名 `target-kb`，窗口标题 `CU R` 只在 AX 树里。
- **影响面**：调用方应优先传 pid；名字匹配走进程名/bundle。
- **优先级**：P2。

### L5 首个自建靶（pid 55923）测试中途自行退出，原因不可归因（P2）

- **现象**：55923 在一轮 HUP 测试后不再存活；未捕获崩溃栈，同机并行 GUI 活动多，无法归因。后续靶 62781 / 76759 复测结论不受影响。
- **优先级**：P2（观察项，未复现）。

---

## 4. 修复前后对比

| # | 主题 | 改之前（R1 实测表现） | 改之后（R2 实测表现） | 证据 |
| --- | --- | --- | --- | --- |
| 1 | 目标解析 | `findApp` 只在 `runningApps()`（过滤 `bundleIdentifier != nil`）里找；缺省参数退化到前台应用；无 bundle 进程连 pid 都查不到 | 统一 `resolveTarget`：显式 pid（int/字符串）> app（名字/bundle/pid 串）> 缺省退前台；给了却找不到抛 `target_not_found`（写清查的是谁、pid 是否活着）；pid 直通 `NSRunningApplication(processIdentifier:)`，无 bundle 进程可枚举/可读 | V5-1/5-2/5-5，V4-2 |
| 2 | 键盘路由 | `typeText` 固定 HID 投前台；`typeIntoPid` 只接影子屏分支；回包 `typed=入参长度`，落没落字都报成功 | `keyboard_policy=direct`（默认）`postToPid` 定向投递；`activate` 先确认已是前台再走 HID；回读校验：`typed=实际新增字符数`、`value_after`、`verified`；回读不到报 `type_unverified`，不打到前台 | V1-1/1-2/1-3，V4-3 |
| 3 | cursor 安全（含本轮闸口修复） | 不抬窗直接合成全局点击，遮挡窗口会被点到；无 owner 校验；且 `via=cursor` 会**先做 AX 坐标探测**，探测失败就掉成 `ax_press_failed`，前台闸口根本走不到 | 闸口前置：`via=cursor` 先查 `isFrontmost`，非前台直接 `target_not_frontmost`，不做任何 AX 探测、不抬窗、不挪光标；已是前台再用 `CGWindowListCopyWindowInfo` 校验坐标处最上层窗口 owner pid，不等不点 | V2-1，V2-3 |
| 4 | activate 策略（含本轮闸口修复） | `keyboard_policy=activate` 的前台闸口被影子屏分支提前绕过：靶在影子屏时直接走直投，非前台也没拦 | 路由选择前先判 `activate` 策略：非前台一律 `activate_rejected_isolation`，不被 shadow/direct 分支绕过；`direct` 才走 `postToPid` | V4-3 |
| 5 | focus / scroll / set_value 的 pid | `focus` 只解析 app，pid 被静默忽略；scroll 不看目标前台状态 | 三者统一走 pid 解析；`focus` 按 pid 激活并如实回报 `frontmost`；`scroll` 非前台拒绝 `target_not_frontmost`；`set_value` 按 pid 定位快照元素 | V4-4，X3，X4 |
| 6 | read / screenshot 的 pid | 无 bundle 进程 `read`/`screenshot` 查不到 | 走统一解析，pid 直通；screenshot 按 pid 过滤 CGWindowList 取窗口号；影子屏内按窗裁剪，隐藏离屏回退全屏并在回包带 pid | V5-2/5-3/5-4 |
| 7 | headless 信号退出 | `LAJI_CU_UI=0` 下三信号不退出：信号源挂 `.main` 队列，主线程卡在 `readLine()` 不泵；只能 `kill -9` | 信号源改挂独立串行队列；handler 执行影子屏回搬 + 存状态后 `exit(0)`；TERM 26 / INT 31 / HUP 138ms 退出，状态文件清除 | V7-1/7-2/7-3 |
| 8 | 主动抢前台 | `bringFront()` / 抬窗散布在 type/key/scroll/click 各路径，静默抢焦点 | 全部移除；前台需求路径默认拒绝并给原因码（`target_not_frontmost` / `activate_rejected_isolation`）；唯一显式入口 `focus` | V2-1，V4-3/4-4 |
| 9 | 回读竞态 | 投递后立刻回读，字符尚未提交会误判未收到 | 400ms 短轮询等字符落地再比对；仍不落地才报错 | V1-1/1-2 |

### 给下一条工作流留的口子（本轮未实现，但未阻碍）

- 没有把 `activate`/抬窗写成唯一通路：AXPress、AXSetValue、direct 直投均可在不抢前台的路径上完成。
- 影子屏显示 id 不落状态文件：`displayID` 仅在本次会话内存活，`leave`/`leaveAll`/退出时归零；状态文件只存各 pid 原 frame，恢复后重新枚举显示。
- 未实现「每任务一块虚拟屏 / 主屏硬闸门 E_ON_MAIN_DISPLAY / 窗口上 laji 徽标」，属紧接着的下一条工作流；本轮代码未对其设阻。

---

## 5. 与用户工作区隔离

### 显示器实测布局

- 基线枚举（无影子屏）：`display 4 bounds=(0,0,1920,1080) main=true`，仅主屏一块。
- 测试中自建影子屏：`display 82 bounds=(-1440,0,1440,900) main=false`；退出销毁，收尾枚举确认只剩主屏。
- 不写死任何虚拟屏坐标；位置判定全部走实时 `CGDisplayBounds`（枚举代码见第 0 节）。

### 投诉截图处置

用户投诉截图显示旧靶窗「CU R」青色窗口盖住主屏 Chrome 标签 `cu-cdp-C2`。该旧靶已按自有 pid `kill -9` 清出主屏（未按名字批量杀）；本轮复测靶不再走主屏离屏兜底，全部放在自建影子屏内。

### 靶窗最终摆放

- 需要在屏内完成的用例（ax 坐标点击、窗口裁剪截图）：先用自有实例 `shadow on` 建影子屏，读回其真实 bounds，把靶摆进那块屏；**没有为了点中而摆回主屏**。靶最终 frame `-1420,40,420×452`，落在影子屏 `(-1440,0,1440,900)` 内。
- 纯后台用例（AXPress、direct 直投、read）：靶同样留在影子屏内；不使用隐藏离屏兜底。
- 启动自检（`/tmp/cu-r2/launch-target.sh` + `check-place.py`）：实时枚举所有活动显示 bounds，读 AX frame 做矩形相交判定；**与任一活动显示区相交且出现在 on-screen 窗口列表 → 拒绝继续并退出 `E_ON_MAIN_DISPLAY`**，不跑后续用例。
- 实测发现：AppKit 会把离屏 frame 夹回可见窄边——直接给 `X=-3000` 启动，窗口被夹回主屏 `x=360`；启动器自检判定相交，已 `kill -9` 拒绝该靶，未留在主屏。

### 验证没盖到主屏

| 检查 | 结果 |
| --- | --- |
| frame 与主屏 `(0,0,1920,1080)` 矩形相交 | 否（`check-place.py`：`display 4 intersects=False`；仅与影子屏 `display 82 intersects=True`） |
| on-screen 窗口列表含靶窗口 | 影子屏内窗口归属影子屏坐标；主屏区域 `0..1920 / 0..1080` 内无靶窗；退出后列表无残留靶 |
| 驱动回包 `frontmost` | 靶始终 `frontmost:false`；投递前后前台 pid 不变（豆包 32155） |
| 靶日志鼠标/滚动事件 | cursor/scroll 拒绝路径下无 `mouseDown`/`mouseUp`/`scroll` 记录 |
| 影子屏残留 | 三信号退出后 `display:0`、状态文件不存在、枚举只剩主屏、靶窗回搬原位 |
| 进程隔离 | 驱动走自有 FIFO `/tmp/cu-in-R`、自有产物 `/tmp/cu-r2/R/laji-cu`；只按自有 pid 清理，未按名字批量 `pkill` |
| 未触碰对象 | 豆包 32155、用户自有 `laji-cu` 59372 全程存活；并行组 Cua Driver / Chrome C2 / TextEdit / Zaomeng 未操作其内容 |

### 已知不可归因项

- 同机多组并行 GUI 回归，前台在豆包 / 文本编辑 / Chrome 间切换；个别时刻的前台归属变化未强行归因到本轮动作。
- 首个靶 55923 自行退出（L5），未取到崩溃栈。
- HUP 退出 138ms 偏慢，未进一步归因（见 V7-3 备注）。

---

## 6. 未覆盖 / 后续建议

- `activate` 策略在「目标已是前台」的 HID 路径未在本机抬得起无 bundle 靶的条件下复测到成功用例；bundle 应用前台场景待下一轮补测。
- 中文 / emoji 的 HID 字符注入沿用既有 `keyboardSetUnicodeString` 路径，本轮未在前台 bundle 应用上做字符级回归（R1 F4 遗留）。
- `list_apps` 放开 bundle 过滤后 helper/后台助手可见性噪音未做二次裁剪。
- 代码改动清单：`helper.swift`（解析器、输入路由、回读校验、隔离拒绝、信号队列、闸口顺序）；`main.swift`、`cdp.swift`、`shadow.m/h`、`scripts/`、`docs/cu-test-report.md` 未改。
