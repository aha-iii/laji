# laji-cu 真机回归测试报告

> 测试对象：`builtin:computer_use` 的 macOS 驱动 `crates/laji-tools/bin/laji-cu`（Swift，v0.1.0）
> 环境：macOS 27.2.1 (26B131) / swiftc 6.4.2 / 主屏 1920×1080 / 虚拟屏 1440×900 @(-1440,0)
> 方式：5 组并行真机回归 + 1 组基线，每组独占自己的 FIFO、日志、靶窗口与端口；每条用例留「请求 / 返回 / 证据 / 结论」四件套。
> 被测二进制编译于 2026-12-04 23:28，全程未重新编译；源码未改动。

## 判定口径

| 档 | 单次 op 耗时 | 人工干预 | 可感知干扰 |
| --- | --- | --- | --- |
| 丝滑 | < 150ms | 0 次 | 无 |
| 可用 | 150–500ms | 0 次 | 轻微（光标瞬移后能回位） |
| 卡顿 | 500–1500ms | 0 次 | 明显 |
| 不可用 | > 1500ms 或超时 | 需要人点「继续」 | 抢走用户鼠标/焦点 |

## 结论摘要

**主干可用、后台路径确实"丝滑"，但有一条会把字打到错的应用里的路由缺陷，必须先修。**

- **稳的**：后台 AX 连打 **100/100 命中、0 丢点**，p50 **110ms** / p95 115ms；只读接口 50/50，p50 **5ms**；冷启动到首个 status **110–118ms**；影子屏进出、截图、CDP 主链路、闸门保护全部通过。
- **不能用的**：`type` / `key` / `focus` / 坐标点击在"只给 pid 或指定了非前台应用"时**不按目标路由**——字可能落到当前前台应用（用户正在用的窗口）或直接丢失，而回包照样返回 `ok:true`、`typed:N`。这是本次唯一的"会误伤用户"的问题，实测 6 次复现（见第 7 节交叉裁决）。
- **退不掉的**：`LAJI_CU_UI=0` 时 **SIGTERM 杀不死**，只能 `kill -9`；宿主每次退出泄漏一个进程（A、E、D 三组独立复现）。
- **半残的**：CDP `eval` 返回对象/数组时不是 JSON 且 `true→1`、`null→"<null>"`；CDP `key` 只发合成事件，`return` 不提交、`cmd+a` 不全选。
- **没走通的**：真实场景"写文档→存到指定路径"卡在保存面板的位置导航（依赖上面那条键盘路由），正文能写、能落盘，但路径/文件名/格式三项口径不达标。

## 覆盖面

| 组 | 覆盖维度 | 用例 | 通过 | 通过但有保留 | 失败 |
| --- | --- | --- | --- | --- | --- |
| 基线 | 连通性（自检/枚举/后台点/异常） | 7 | 4 | 2 | 1 |
| A | 冷启动、status、枚举、读界面、异常输入、进程生命周期 | 32 | 24 | 6 | 2 |
| B | click / doubleclick / rightclick / click_at(ax·cursor) / type / key / set_value / scroll / focus、闸门放行 | 29 | 18 | 7 | 4 |
| C | CDP：status / enable / read / click / type / key / eval / 错误路径 | 36 | 26 | 8 | 2 |
| D | shadow on/off/off_all/kill-9 恢复、screenshot、预览小窗 | 23 | 13 | 10 | 0 |
| E | 连打 100 次、只读 50 次、并发入队、长文本、E2E、RSS、收尾 | 21 | 13 | 4 | 4 |
| **合计** | | **148** | **98** | **37** | **13** |

> 「通过但有保留」指功能确实跑通、但有一条口径没能闭环（多为并行测试互相遮挡导致落点/符号无法在靶侧复核，或受"用户正在用电脑"影响无法归因）。这类不按失败计，也不写成完全通过。

证据：截图 12 张（`docs/preview/test-*.png`）、各组原始回包与靶日志（`docs/preview/part-*-raw-*.log`）。

## 0. 基线用例（正式铺开前由主测人先行验证）

确认「驱动能起、枚举能用、后台能点、异常不崩」，后续各节在此基础上展开。7 条中 6 通过，1 条失败（无 bundle 进程查不到，属路由缺陷的第一个征兆）。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | 自检 | status 基础字段 | `{"op":"status"}` | ok, ax_trusted=true, screen_capture=true, input_tap=true, version=0.1.0 | 56 | 无 | PASS |
| S2 | 枚举 | list_apps 全量 | `{"op":"list_apps"}` | ok, 返回带 pid/bundle/active/path 的进程列表（Chrome 3466 为 active） | 55 | 无 | PASS |
| S3 | 枚举 | get_app 找 shell 直起的无 bundle 进程 | `{"op":"get_app","app":"CUTarget"}` | `err: 没有在运行的进程里找到 CUTarget` | 22 | 无 | PASS* |
| S4 | 枚举 | get_app 用 pid 兜底同一进程 | `{"op":"get_app","app":"61220"}` | `err: 没有在运行的进程里找到 61220` | 21 | 无 | FAIL（见第 6 节 F7） |
| S5 | 点击 | 后台窗口按坐标点，via=ax | `{"op":"write","pid":61220,"action":"click_at","x":980,"y":660,"via":"ax"}` | ok, via:ax；靶日志 `1796398455.289 buttonPressed` | 179 | 无 | PASS |
| S6 | 闸门 | paused=true 时后台 AX 点击（不带 force） | 同上，status.paused=true | ok，仍放行；靶日志再记一条 `buttonPressed` | 144 | 无 | PASS*（走 backgroundOK 分支，符合设计） |
| S7 | 异常 | 非法 op / 非法 JSON | `{"op":"nope"}` / `not json` | `err: 不认识的 op nope…`（附 op 清单）/ `{"id":0,"ok":false,"error":"请求不是合法 JSON"}` | 37 / 即时 | 无 | PASS |

### 基线阶段的失败项

```
### 基线 F1 get_app / read / screenshot 无法用 pid 兜底无 bundle 进程
- 最小复现：
  LAJI_TARGET_LOG=/tmp/x.log /tmp/cu-targets/target-kb &          # 记下 pid
  echo '{"id":1,"op":"get_app","app":"<pid>"}' > /tmp/cu-in
- 期望：pid 分支直接命中（findApp 里确写了 pid_t(q) 这条路）
- 实际：err 没有在运行的进程里找到 <pid>
- 可能原因：findApp 的 pid 分支只在 runningApps() 结果里搜，而 runningApps() 过滤了
  bundleIdentifier != nil，无 bundle 进程连 pid 都查不到。write 走 rawPid 直通不受影响，
  造成「能点不能读」的能力不对称。
- 影响面：降级可用（自建靶、命令行工具无法 read/screenshot；真实 .app 不受影响）
- 修复优先级：P2（与第 6 节 F7 同源合并处理）
```


## 1. 基础面：冷启动、自检、枚举、读界面、异常输入

> 被测：`crates/laji-tools/bin/laji-cu` v0.1.0（未重新编译），macOS 27.2.1，主屏 1920×1080，虚拟屏 1440×900 @(-1440,0)。
> 本组独占 FIFO `/tmp/cu-in-A` 与日志 `/tmp/cu-A-*.log`；原始回包存档：`docs/preview/part-A-raw-out.log`、`docs/preview/part-A-raw-err.log`。
> 边界：本组只测 进程生命周期与 status / list_apps / get_app / read / 异常输入；未碰 write、CDP、shadow、截图预览、性能压测（其他组并行负责）。

**一句话结论：基础面整体丝滑可用。** 28 条实测 op 回包耗时 p50=53ms（min 22 / max 98，全部 <150ms 丝滑档），枚举与读界面字段自洽，畸形输入不崩不卡死；发现 1 个 P1（headless 模式 SIGTERM 不退出进程）和 5 个 P2 边界/口径问题，无 P0 阻断项。

> 说明：被测期间前台频繁切换、`status.paused` 多次为 `true`。按已知行为，`paused` 只影响 write 闸门，不影响 read / list_apps / get_app；本组所有读类回包均正常返回即为佐证。

### A1. 冷启动与自检

这一节测驱动从拉起至首次 status 成功返回的墙钟耗时、status 字段完整性与 stderr 启动告警；三次冷启动均在 120ms 内，字段齐全、类型正确，stderr 仅有一行 `ready`，无告警。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A-01 | 自检 | 冷启动计时 #1（A1 实例） | `{"id":1,"op":"status"}` | ok:true，ax_trusted/screen_capture/input_tap 均 true，version=0.1.0 | 冷启动墙钟 118；回包 51 | 无 | PASS |
| A-02 | 自检 | 冷启动计时 #2（A2 实例） | `{"id":1,"op":"status"}` | ok:true，字段同上 | 冷启动墙钟 116；回包 51 | 无 | PASS |
| A-03 | 自检 | 冷启动计时 #3（A3 实例） | `{"id":1,"op":"status"}` | ok:true，字段同上 | 冷启动墙钟 110；回包 50 | 无 | PASS |
| A-04 | 自检 | status 字段完整性 #1 | `{"id":1,"op":"status"}` | 见四件套 S-1 | 51 | 无 | PASS |
| A-05 | 自检 | status 字段完整性 #2 | `{"id":2,"op":"status"}` | 见四件套 S-2 | 59 | 无 | PASS |
| A-06 | 自检 | stderr 启动告警检查 | 三次启动后分别 cat err 日志 | 仅 `laji-cu 0.1.0 ready`，无 warning/error/堆栈 | — | 无 | PASS |

#### 四件套：status 字段完整性

**S-1（id=1，A1）**
- 请求 JSON：`{"id":1,"op":"status"}`
- 返回 JSON：
```json
{"id":1,"ok":true,"data":{"human_idle_ms":null,"ax_trusted":true,"front":{"name":"豆包","pid":32155,"bundle":"com.bot.pc.doubao"},"version":"0.1.0","paused":false,"os":"27.2.1","screen_capture":true,"snapshots":[],"input_tap":true}}
```
- 证据：`docs/preview/part-A-raw-err.log`（启动行）；回包原文见本节记录。
- 结论：PASS。字段逐项核对：`version`(string)、`ax_trusted`(bool)、`screen_capture`(bool)、`os`(string)、`snapshots`(array)、`paused`(bool)、`human_idle_ms`(null 或 int)、`input_tap`(bool)、`front`({pid:int,name:string,bundle:string})，类型与 `opStatus()` 返回结构一致，无缺失字段。

**S-2（id=2，A1）**
- 请求 JSON：`{"id":2,"op":"status"}`
- 返回 JSON：
```json
{"id":2,"ok":true,"data":{"input_tap":true,"os":"27.2.1","screen_capture":true,"version":"0.1.0","human_idle_ms":265,"ax_trusted":true,"snapshots":[],"paused":true,"front":{"bundle":"com.bot.pc.doubao","name":"豆包","pid":32155}}}
```
- 证据：同上日志；`human_idle_ms` 本次为 int 265，与 S-1 的 null 两种形态均在代码允许范围内（`humanIdleMs as Any? ?? NSNull()`）。
- 结论：PASS。第二次采样字段再次齐全；`paused=true` 属设计行为，不影响读类接口。

### A2. 应用枚举：list_apps / get_app

这一节测两次枚举的条数稳定性、active 一致性、按名/按 pid 命中、不存在进程与空串兜底，以及无 bundle 进程的可见性边界；两次 list_apps 各 64 条、pid 集合完全一致，`active:true` 唯一且等于 `status.front`。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A-07 | 枚举 | list_apps #1 | `{"id":3,"op":"list_apps"}` | ok:true，count=64，pid/bundle/name/active 齐全 | 56 | 无 | PASS |
| A-08 | 枚举 | list_apps #2 | `{"id":4,"op":"list_apps"}` | ok:true，count=64，pid 集合与 #1 完全一致 | 29 | 无 | PASS |
| A-09 | 枚举 | active 唯一性与 front 一致性 | 对比 id3/id4 与 id2 | 仅 32155 为 active，与 status.front.pid 相同 | — | 无 | PASS |
| A-10 | 枚举 | get_app 按真实 app 名 | `{"id":5,"op":"get_app","app":"文本编辑"}` | ok，pid=23277，bundle=com.apple.TextEdit，window_count=1 | 55 | 无 | PASS |
| A-11 | 枚举 | get_app 按 pid 字符串 | `{"id":6,"op":"get_app","app":"3466"}` | ok，Google Chrome pid=3466，window_count=1 | 59 | 无 | PASS |
| A-12 | 枚举 | get_app 不存在的名字 | `{"id":7,"op":"get_app","app":"NoSuchAppXYZ123"}` | `err: 没有在运行的进程里找到 NoSuchAppXYZ123。用 list_apps 看有哪些。` | 27 | 无 | PASS |
| A-13 | 枚举 | get_app 空字符串 | `{"id":8,"op":"get_app","app":""}` | ok，静默返回前台应用 豆包 32155 | 55 | 无 | PASS*（见 F5） |
| A-14 | 枚举 | 多窗口 window_count 与列表长度核对 | `{"id":33,"op":"get_app","app":"访达"}` | window_count=3，windows[] 长度=3；标题/坐标/role 自洽 | 52 | 无 | PASS*（见 F6） |
| A-15 | 枚举 | 无 bundle 靶进程不可见性边界 | `{"id":31,"op":"get_app","app":"CU Target A"}`；`{"id":32,"op":"list_apps"}` | get_app 报未找到；list_apps 中无靶 pid 70744（符合已知行为） | 51 | 无 | PASS*（已知边界，非缺陷） |

#### 枚举核对明细

- **条数与稳定性**：两次 list_apps 均为 64 条；pid 集合差集为空（脚本比对 `s3==s4 = True`）。
- **active 一致性**：两次采样 `active:true` 均只有 pid 32155，与 `status.front.pid` 一致；无多个 active。
- **脏数据检查**：无缺 `bundle`、无缺 `name` 的条目；2 个 WebContent 进程缺 `path`（pid 17389「Clash Verge Web Content」、pid 63675「“贝锐向日葵”网页内容」），见 F4。
- **get_app 自洽性**：A-10 文本编辑 1 窗口，标题「未命名5」，frontmost=false；A-11 Chrome 1 窗口；返回字段 `pid/name/bundle/frontmost/windows/window_count` 齐全。
- **多窗口排序**：被测时刻 Chrome 仅 1 个窗口，未构造第二个 Chrome 窗口（避免抢用户焦点、且 write 归 B 组），故 Chrome 多窗口排序本轮未充分覆盖；Finder 3 窗口的 `window_count` 与列表长度一致。
- **无 bundle 边界复现**：shell 直起的 `target-generic`（pid 70744，日志 `/tmp/cu-A-target.log.info` 记录按钮/输入框屏幕坐标）在 list_apps/get_app 中均不可见，与任务给定的已知行为一致；write 可用 pid 直通不在本组范围。

### A3. 读界面：read

这一节测真实 app 的 AX 树文本可读性、越界窗口号、无窗口进程与多档 `max_chars` 的截断口径；TextEdit/Chrome 的节点类型、标题、值可读且无截断错乱，越界窗口号被静默钳位，无窗口进程返回明确错误。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A-16 | 读界面 | read TextEdit 默认窗口 | `{"id":9,"op":"read","app":"文本编辑"}` | ok，window=0，rows=44，nodes=48，truncated=false | 98 | 无 | PASS |
| A-17 | 读界面 | read TextEdit 越界窗口号 99 | `{"id":10,"op":"read","app":"文本编辑","window":99}` | ok，钳位到 window=0，返回同一窗口 | 90 | 无 | PASS*（见 F2） |
| A-18 | 读界面 | read 无窗口/后台 agent | `{"id":17,"op":"read","app":"CoreLocationAgent"}` | `err: CoreLocationAgent 没有可读窗口（可能最小化或还没加载完）。` | 53 | 无 | PASS |
| A-19 | 读界面 | read Chrome，max_chars=1200 | `{"id":11,"op":"read","app":"Google Chrome","max_chars":1200}` | ok，truncated=true，rows=97，nodes=155，正文带「…（已截断，共 97 行…）」标记 | 61 | 无 | PASS |
| A-20 | 读界面 | read Chrome，max_chars=200000 | `{"id":12,"op":"read","app":"Google Chrome","max_chars":200000}` | ok，truncated=true，rows=97，nodes=156，正文无截断标记 | 59 | 无 | PASS*（见 F3） |
| A-21 | 读界面 | read 不存在的 app | `{"id":21,"op":"read","app":"NoSuchAppXYZ123"}` | `err: 没有找到 NoSuchAppXYZ123。先 list_apps。` | 25 | 无 | PASS |

#### read 明细与可读性

- **A-16 TextEdit**：树结构为 `Window → TextArea / ScrollBar / Ruler… / Group「设置格式」→ CheckBox/Button/PopUpButton…`，控件 role、标题（粗体/斜体/下划线…）、值（Helvetica、12、1.0…）可读，未见乱码或半行截断；TextArea 值为文稿现有内容，本轮未对用户已有文稿做任何写入。
- **A-17 越界窗口**：`window=99` 未报错，返回体 `window=0`、标题与默认读一致；代码路径 `let idx = min(max(window, 0), wins.count - 1)` 做了钳位（helper.swift:448），调用方无法察觉窗口号不存在，见 F2。
- **A-18 无窗口**：CoreLocationAgent 的 `get_app` 返回 `windows=[]`、`window_count=0`，read 按预期抛「没有可读窗口」错误，错误信息含可能原因与提示。
- **A-19 / A-20 截断口径比对**：

| 档位 | 实际字符数 | truncated | 正文截断标记 | hint | 备注 |
| --- | --- | --- | --- | --- | --- |
| max_chars=1200（budget 1200） | 1234 | true | 有 | 有 | 字符超预算，标记与字段一致 |
| max_chars=200000（budget 18000） | 2737 | true | 无 | 有 | 字符未超预算，但 walk 节点/字符上限触发，字段与标记口径不一致，见 F3 |

- **可读性抽查**：Chrome 页面地址栏值、侧栏按钮、输入框、标签页 RadioButton 文本均完整带出；未发现节点标题被值覆盖、或行内文字错位。

### A4. 异常输入容错

这一节测非法 op、非 JSON、空行、缺字段、类型错配等畸形输入；8 条全部被兜住，进程不崩、不卡死，错误之后再发 status 连通正常，错误信息可读并给出下一步提示。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A-22 | 异常 | 非法 op | `{"id":18,"op":"nope"}` | `err: 不认识的 op nope。可用：status / list_apps / get_app / read / write / screenshot / shadow / cdp / resume` | 22 | 无 | PASS |
| A-23 | 异常 | 非 JSON 行 | `not json at all` | `{"id":0,"ok":false,"error":"请求不是合法 JSON：not json at all"}`（驱动已回包；cu.sh 脚本侧因自身解析 id 崩溃显示 timeout，非驱动问题） | 即时 | 无 | PASS |
| A-24 | 异常 | 空行 / 纯空白行 | 空行、`   ` 各一条 | 日志行数前后 22→22，0 条回包，符合「空行忽略」设计 | — | 无 | PASS |
| A-25 | 异常 | JSON 缺 op 字段 | `{"id":24,"app":"文本编辑"}` | `err: 不认识的 op 。可用：…` | 23 | 无 | PASS |
| A-26 | 异常 | 截断 JSON | `{` | `{"id":0,"ok":false,"error":"请求不是合法 JSON：{"}` | 即时 | 无 | PASS |
| A-27 | 异常 | window 参数类型错配 | `{"id":22,"op":"read","app":"文本编辑","window":"abc"}` | ok，`"abc"` 转 Int 失败后静默兜底为 0，读回 window=0 | 50 | 无 | PASS*（见 F5） |
| A-28 | 异常 | 错误后连通性回归 | `{"id":23,"op":"status"}` | ok:true，字段齐全，后续请求正常 | 48 | 无 | PASS |

#### 容错明细

- **不崩不卡死**：上述畸形输入之后，A-28 的 status 与后续 list_apps/get_app/read 均正常返回；进程未退出、未挂起。
- **错误提示质量**：非法 op 附可用 op 清单；未找到进程提示先用 list_apps；非 JSON 回包带截断后的原始行内容，可定位问题。
- **脚本侧备注**：A-23 中 `/tmp/cu-targets/cu.sh` 在解析非 JSON 入参的 id 时 `json.loads` 抛错，导致轮询匹配不到 `id:0` 而显示 `timeout:true`；直接查驱动日志确认错误包已正常发出。这是测试脚本问题，不计入驱动缺陷。

### A5. 进程生命周期与退出干净度

这一节分别用 SIGTERM、SIGKILL 停实例，检查残留进程、FIFO 读方与 shadow 状态文件，并验证重启后 status 可用；KILL 路径退出干净无残留，但 headless 模式下 SIGTERM 无法让进程退出，是本节唯一 P1。

| # | 维度 | 用例 | 请求/操作 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A-29 | 生命周期 | kill -TERM 停 A1（pid 63013） | `kill -TERM 63013`，等 1.5s 后 `ps -p` 并发 status | 进程仍存活（STAT S），且继续回包 status；见 F1 | — | 无 | FAIL |
| A-30 | 生命周期 | kill -KILL 停 A1 | `kill -KILL 63013` | 进程退出；`$TMPDIR/laji-cu-shadow.json` 不存在；无残留二进制实例 | — | 无 | PASS |
| A-31 | 生命周期 | kill -TERM 复验 A2（pid 70076） | `kill -TERM 70076`，等 1.5s 后 `ps -p` | 进程仍存活，缺陷可稳定复现；见 F1 | — | 无 | FAIL |
| A-32 | 生命周期 | KILL A2 后重启 A3，status 回归 | 新起实例后 `{"id":2,"op":"status"}` | ok:true，字段齐全，重启链路正常 | 53 | 无 | PASS |

#### 退出明细

- **KILL 路径**：强杀后进程消失；本轮未进入 shadow 桌面，临时目录无 `laji-cu-shadow.json` 残留；A1 被杀前未保存任何影子窗口状态。
- **TERM 路径（F1）**：连续两个实例（63013、70076）发 SIGTERM 后均未退出；A1 在 TERM 之后还响应了 id=30 的 status 请求。除 SIGTERM 外，本组未验证 SIGINT/SIGHUP（代码走同一套 dispatch source，结论可类推）。
- **FIFO 与别人的实例**：收尾只清理了 A 组自己的 FIFO/日志/pid 文件；机器上 59372、61124、62811、62932、62983、63106、63409 等其他实例全程未动。

### A6. 本轮未执行（边界外 / 条件不足）

| 项 | 原因 |
| --- | --- |
| write 点击/输入/滚动/焦点、坐标 x=1e9、负坐标等坐标边界 | 输入原语组 B 负责，本组不碰 |
| CDP 通道 | 组 C 负责 |
| shadow 影子桌面、截图、预览小窗 | 组 D 负责 |
| 性能压测、长稳端到端 | 组 E 负责 |
| 最小化 app 的 read | 本轮以无窗口 agent（CoreLocationAgent）同一路径覆盖；最小化分支未单独构造，避免改动用户窗口状态 |
| Chrome 多窗口排序与 window_count 充分核对 | 被测时刻 Chrome 仅 1 个窗口；未抢焦点开第二个窗口 |

### A7. 失败项

#### F1 headless（LAJI_CU_UI=0）模式下 SIGTERM 不能退出驱动进程
- 最小复现：
```bash
cd /Users/lucongming/workspace/aha/laji
rm -f /tmp/cu-in-t && mkfifo /tmp/cu-in-t && ( sleep 100000 > /tmp/cu-in-t & )
LAJI_CU_UI=0 nohup ./crates/laji-tools/bin/laji-cu < /tmp/cu-in-t > /tmp/cu-t-out.log 2>/tmp/cu-t-err.log &
TPID=$!; sleep 1
kill -TERM $TPID; sleep 1.5; ps -p $TPID -o pid,stat,command   # 进程仍在
```
- 期望：收到 SIGTERM 后执行清理（影子窗口回搬）并 `exit(0)`，进程消失。
- 实际：进程仍存活（STAT S），继续响应后续 status；连续两个实例（63013、70076）稳定复现。
- 可能原因：`main.swift` 在 `LAJI_CU_UI=0` 时直接在主线程调用 `inputLoop()`，阻塞在 `readLine()`；`helper.swift:1818 installShadowCleanup()` 把 SIGTERM/SIGINT/SIGHUP 交给 `.main` 队列的 `DispatchSourceSignal`，而主线程被读循环占住，main 队列事件永不派发；同时 `signal(sig, SIG_IGN)` 已屏蔽默认终止动作。结果是信号既不走默认退出，handler 又跑不到，进程赖住。带 UI 的模式主线程跑 `app.run()` 能泵 main 队列，所以该路径在 GUI 模式下不暴露。
- 影响面：降级可用。宿主若用 SIGTERM 停止 headless 驱动会泄漏一个进程；stdin 关闭的退出路径（inputLoop 结束后 main.async exit(0)）仍可用，主流程不阻断。
- 修复优先级：P1。建议：headless 模式不要依赖 main 队列派发信号——要么在独立队列上挂 DispatchSourceSignal 后直接 `exit(0)`，要么注册可在信号上下文安全执行的 C handler 置位标志、由读循环每轮检查退出；清理逻辑仍可复用 `Shadow.shared.leaveAll(save:)`。

#### F2 read 越界 window 号被静默钳位到 0，调用方无感知
- 最小复现：
```bash
echo '{"id":1,"op":"read","app":"文本编辑","window":99}' > /tmp/cu-in-A
```
- 期望：窗口号越界时返回 `ok:false` 明确错误（或在 data 中回显被钳位），便于上层定位。
- 实际：`window=99` 被钳位为 `0`，返回体 `window=0` 与默认读一致，无任何告警（helper.swift:448 `let idx = min(max(window, 0), wins.count - 1)`）。
- 可能原因：钳位是有意做的兜底，但缺少「请求窗口不存在」的反馈通道；get_app 同样不校验 window 参数。
- 影响面：仅边界。多窗口 app 上层传错窗口号时会静默读到主窗口，可能造成误判。
- 修复优先级：P2。建议：越界时返回错误 `窗口号 99 不存在，该应用共 N 个窗口`；或至少在返回体加 `window_clamped: true`。

#### F3 `truncated` 字段与正文截断标记存在两层口径，大预算下字段为 true 但无标记
- 最小复现：
```bash
echo '{"id":1,"op":"read","app":"Google Chrome","max_chars":200000}' > /tmp/cu-in-A
```
- 期望：`truncated` 与正文截断标记、`hint` 三者口径一致；哪一层截断就报哪一层。
- 实际：max_chars=200000 时正文 2737 字符（未超 18000 上限），无「…（已截断…）」标记，但 `truncated=true`、`hint` 仍在；对照 max_chars=1200 时字符超预算、标记与字段一致。
- 可能原因：`walk(...)` 在节点数/内部字符数/深度触顶时置 `truncated=true`（helper.swift:229、253），而正文预算截断是另一层（helper.swift:459-463）；两层共用一个字段，未区分「节点/树被截」与「文本预算被截」。
- 影响面：仅边界。上层仅凭 `truncated` 判断是否需要调大 max_chars 时，可能误判为文本太长。
- 修复优先级：P2。建议：拆成 `truncated_nodes`（树遍历触顶）与 `truncated_budget`（文本预算触顶）；或在无预算截断时不挂文本截断标记、hint 措辞区分原因。

#### F4 部分 WebContent 进程条目缺 `path` 字段
- 最小复现：
```bash
echo '{"id":1,"op":"list_apps"}' > /tmp/cu-in-A   # 检查 apps[].path
```
- 期望：`path` 要么必有，要么在协议层显式标注可为空；调用方不会假定字段存在。
- 实际：pid 17389「Clash Verge Web Content」、pid 63675「“贝锐向日葵”网页内容」无 `path`；其余条目齐全。`bundle`/`name` 均不缺。
- 可能原因：`appInfo` 仅在 `app.bundleURL` 非空时写入 `path`（helper.swift:145），XPC/WebContent 进程拿不到 bundleURL。
- 影响面：仅边界。若上层代码直接读 `path` 不判空会出 nil 解包问题。
- 修复优先级：P2。建议：缺省时回退到 bundle 可执行路径，或在协议文档注明 `path` 可选并保持空串占位。

#### F5 参数类型错配与空字符串被静默兜底，不返回参数错误
- 最小复现：
```bash
echo '{"id":1,"op":"read","app":"文本编辑","window":"abc"}' > /tmp/cu-in-A
echo '{"id":2,"op":"get_app","app":""}' > /tmp/cu-in-A
```
- 期望：类型不符（window 应为 int）返回参数错误；空串按「未指定 app」还是「前台兜底」应有明确约定并报错或显式回显。
- 实际：`"abc"` 转 Int 失败后走默认值 0（helper.swift:1788 `req["window"] as? Int ?? 0`），静默读回主窗口；`get_app` 空串被当成前台应用返回（helper.swift:152）。
- 可能原因：参数解析全部用可选绑定 + 静默默认值，没有参数校验层；空串与缺参共用同一条「取前台」路径。
- 影响面：仅边界。调用方传参笔误时不会立刻暴露，事后难追溯。
- 修复优先级：P2。建议：入参类型不符返回 `err: 参数 window 类型应为 number，实际为 string`；空串与缺参区分语义，或在返回体注明 `resolved_from: frontmost`。

#### F6 访达窗口列表混入非 AXWindow 角色条目
- 最小复现：
```bash
echo '{"id":1,"op":"get_app","app":"访达"}' > /tmp/cu-in-A
```
- 期望：`windows[]` 只包含真实 AXWindow 窗口，`window_count` 与之一致。
- 实际：Finder 返回 3 条，前两条为 AXWindow（「工作台原型」「造梦AI-暗色玻璃-v8-交付」），第三条 role 为 `AXScrollArea`，坐标 x=-1440、尺寸 3360×1080；`window_count=3` 与列表长度一致，但含一条非窗口条目。
- 可能原因：`axWindows` 从 `kAXWindowsAttribute` / `kAXFocusedWindowAttribute` 取元素后未按 role 过滤（helper.swift:178-193）；该 ScrollArea 可能是跨屏/桌面背景类容器被误收。
- 影响面：仅边界。上层按 windows 列表定位窗口或截图时可能取到这条异常条目。
- 修复优先级：P2。建议：收集后过滤 `role != "AXWindow"` 的元素，或在条目里标注 `is_window:false` 供上层忽略。


## 2. 输入原语：点击、输入、滚动、焦点

> 被测：`crates/laji-tools/bin/laji-cu` v0.1.0（未重新编译），macOS 27.2.1，主屏 1920×1080，虚拟屏 1440×900 @(-1440,180)。
> 本组独占 FIFO `/tmp/cu-in-B` 与日志 `/tmp/cu-B-*.log`；原始回包存档：`docs/preview/part-B-raw-out.log`（57 条）、`docs/preview/part-B-raw-err.log`（仅一行 `laji-cu 0.1.0 ready`）；靶 App 日志：`docs/preview/part-B-target.log`；截图：`docs/preview/test-B-01.png`、`docs/preview/test-B-target.png`。
> 边界：只测 `op:"write"` 的 `click / doubleclick / rightclick / click_at / type / key / set_value / scroll / focus`，含前台/后台差异与暂停闸门放行规则；未碰 CDP、shadow 桌面包、截图预览小窗、冷启动与 list_apps 枚举、性能压测（其他组并行负责）。未重启/接管用户已有应用与他人实例（机器上另有 A/C/D/seed/E 实例，均未按名字 pkill）。
> 自有靶：无 bundle 进程 `target-generic`，pid **72135**，标题 `CU B`，落点 X=600/Y=520；按钮中心 `button_screen=[780,440]`，输入框中心 `field_screen=[810,346]`（左上角原点全局坐标）。元素级操作按规则在真实 bundle 应用「文本编辑」pid **23277**（自有空文稿 未命名7）上做。

**一句话结论：AX 后台点击 / 按元素点击 / set_value / 真实按键 / 焦点切换主链路可用，闸门「后台 AX 放行、前台拦截、force 盖过」规则被证据钉死；但发现 2 个 P1（`type` 的 Unicode 注入插不进字且虚报 typed 数；`focus` 忽略 pid、静默聚焦前台应用）和 1 个 P1 级隐患（cursor 路径对无 bundle 靶不抬窗，真实鼠标事件落到遮挡上层窗口），另有 2 个 P2 设计/口径问题。**

> 环境归因说明（重要）：被测期间机器上有多组并行 GUI 回归，前台在 豆包/文本编辑/计算器/Electron/Chrome 之间频繁切换，多个窗口叠在主屏中央。本组测前均用 `NSEvent.mouseLocation` + `NSWorkspace.frontmostApplication` 记录基线；凡是光标/焦点位移无法与并行操作归因的，记「不可归因」，不硬判 bug。无 bundle 靶窗口被上层窗口遮挡时，cursor 路径事件落不到靶上，已在对应用例标注。
> 闸门基线：`status.paused=true`（`human_idle_ms` 随并行操作波动），`ax_trusted=true / screen_capture=true / input_tap=true`。按已知规则：`paused` 时 write 被拦并回 `user_took_over`，例外为 ①`force:true`；②AX 类路径（`index/name` 或 `via=ax` 带坐标）且目标 pid 不是当前前台；③目标在影子屏。

### B1. 基线与自检

这一节记录驱动可用性与闸门初始状态；status 读类不受闸门影响。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B-00 | 自检 | status 基线字段 | `{"op":"status"}` | ok，`version=0.1.0, ax_trusted=true, screen_capture=true, input_tap=true, paused=true, front={pid:32155,name:豆包}`；`os=27.2.1` | 56 | 无 | PASS |
| B-00b | 环境 | 基线光标/前台 | `NSEvent.mouseLocation` + frontmost | 光标 bottom-left(1321,732)（左上角 y≈348），前台豆包 32155；测前再次记录 | — | 无 | PASS |

### B2. 点击：后台 AX / 前台闸门 / force / cursor / 打偏

这一节测 `click_at` 三条路径（ax / cursor / auto）在后台与前台靶上的命中、光标干扰与闸门放行。坐标均为靶按钮 `(780,440)`。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B-01 | 点击·后台 | `click_at via=ax`，靶在后台、前台为别的应用 | `{"op":"write","pid":72135,"action":"click_at","x":780,"y":440,"via":"ax"}` | `ok, via:"ax", at:[780,440]`；靶日志 `buttonPressed value=`（`docs/preview/part-B-target.log` 第2行）；光标前后均 (600,380) 未动，前台未变（计算器 70039）；截图 `docs/preview/test-B-01.png` | 148 | 无（光标未动、未抢焦点） | PASS |
| B-02 | 闸门·前台 | 靶即前台时，不带 force 的 AX 坐标点 | `{"op":"write","action":"click_at","x":780,"y":440,"via":"ax"}`（不带 pid/app，`findApp` 退化为前台应用） | `ok:false, error:"user_took_over：…laji-cu 已暂停，这一次没有点。…确实要我盖上去就传 force=true。"`；靶日志无新 `buttonPressed`；光标/前台不变 | 23 | 无 | PASS |
| B-03 | 闸门·放行 | 同上后台靶带 `force:true` | `{"op":"write","pid":72135,"action":"click_at","x":780,"y":440,"via":"ax","force":true}` | `ok, via:"ax", at:[780,440]`；靶日志第3行 `buttonPressed value=` | 139 | 无 | PASS |
| B-04 | 点击·cursor | `via=cursor`，不带 force（闸门应拦） | `{"op":"write","pid":72135,"action":"click_at","x":780,"y":440,"via":"cursor"}` | `ok:false, user_took_over`；光标未动，靶无事件 | 23 | 无 | PASS |
| B-05 | 点击·cursor | `via=cursor` + `force:true` 实测光标落点与命中 | 同上加 `"force":true` | `ok, via:"cursor", at:[780,440]`；光标由 (600,380) 跳到 (780,640) bottom-left（左上角 y=440，与靶按钮一致），**点完光标留在点击点、未回位**；靶日志无新 `mouseDown/buttonPressed`（事件落在遮挡上层窗口，见 F3） | 279 | 光标跳到 (780,440) 未回位 | PASS* |
| B-06 | 点击·打偏 | 按钮外下方 40px，`via=ax` | `{"op":"write","pid":72135,"action":"click_at","x":780,"y":480,"via":"ax"}` | `ok:false,"这个坐标上没能按下去：…改用 via=cursor 会挪光标真点。"`；靶日志无新事件 | 23 | 无 | PASS |
| B-07 | 点击·窗外 | 靶窗口外 (100,100)，`via=ax` | `{"op":"write","pid":72135,"action":"click_at","x":100,"y":100,"via":"ax"}` | 同上 `没能按下去`；靶日志无 `buttonPressed/mouseDown` | 54 | 无 | PASS |
| B-08 | 点击·右键 | `rightclick via=cursor` + force | `{"op":"write","pid":72135,"action":"rightclick","x":780,"y":440,"via":"cursor","force":true}` | `ok, via:"cursor", action:"rightclick", at:[780,440]`；靶日志无 `rightMouseDown`（遮挡 + F3，事件未达靶） | 267 | 光标在 (780,440) | PASS* |
| B-09 | 点击·双击 | `doubleclick` 坐标路径 via=cursor + force | `{"op":"write","pid":72135,"action":"doubleclick","x":780,"y":440,"via":"cursor","force":true}` | `ok, via:"cursor", action:"doubleclick", at:[780,440]`；坐标路径下双击只走单次 `clickAt`（见 F3 备注），靶日志无 `mouseDown#2` | 260 | 光标在 (780,440) | PASS* |

#### 2.1 四件套详情

**B-01 后台 AX 命中（闸门后台放行）**
- 请求：`{"id":40,"op":"write","pid":72135,"action":"click_at","x":780,"y":440,"via":"ax"}`
- 返回：`{"data":{"action":"click_at","via":"ax","at":[780,440]},"ok":true,"id":40}`
- 证据：`part-B-target.log`
  ```
  1796398959.524 ready frame=600,520,420,452 btn=780,440
  1796398994.559 buttonPressed value=
  ```
  测前 probe `mouse=600,380 front=70039,计算器`；测后 `mouse=600,380 front=70039,计算器`。
- 结论：**PASS**。靶在后台、前台为文本编辑，`paused=true` 下 AX 后台路径绕过闸门命中按钮；`axPressAt` 走应用元素树语义按下，不挪光标、不抢焦点。

**B-02 前台靶被闸门拦截**
- 请求：`{"id":21,"op":"write","action":"click_at","x":780,"y":440,"via":"ax"}`（无 pid/app，闸门目标=前台应用）
- 返回：`{"ok":false,"id":21,"error":"user_took_over：你正在操作这台电脑，laji-cu 已暂停，这一次没有点。等你点了浮层上的「继续」再发一次；确实要我盖上去就传 force=true。"}`
- 证据：靶日志无新增；probe 前后 `front=70039,计算器` 未变；23ms 内返回，未合成任何鼠标事件。
- 结论：**PASS**。目标即前台时 `backgroundOK=false`，闸门拦截与提示文案符合设计。

**B-05 cursor 路径光标落点**
- 请求：`{"id":51,"op":"write","pid":72135,"action":"click_at","x":780,"y":440,"via":"cursor","force":true}`
- 返回：`{"data":{"action":"click_at","at":[780,440],"via":"cursor"},"ok":true,"id":51}`
- 证据：测前 `mouse=600,380`，测后 `mouse=780,640`（bottom-left；左上角 y=1080−640=440）。靶日志无 `mouseDown#`。
- 结论：**PASS***。光标确实被搬到指定坐标并合成真实点击，但留在点击点不回位；靶未收到事件，归因于无 bundle 靶未被抬窗、被上层窗口遮挡（F3）。

### B3. 按元素点击（name / index，真实应用 TextEdit）

这一节在 TextEdit 快照上按 `name` 与 `index` 点同一个 CheckBox「粗体」（快照 s1 节点 21），并校验快照失效/找不到元素时的报错可读性。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B-10 | 元素·name | 按 `name:"粗体"` 点 CheckBox | `{"op":"write","app":"23277","action":"click","name":"粗体","force":true}` | `ok, target:"s1:21", via:"axpress"`；复测快照 value `0→1` | 145 | 无（光标未动、前台未抢） | PASS |
| B-11 | 元素·index | 按 `index:21` 再点一次 | `{"op":"write","app":"23277","action":"click","index":21,"force":true}` | `ok, target:"s2:21", via:"axpress"`；value `1→0` | 141 | 无 | PASS |
| B-12 | 异常·越界 | `index:999` | `{"op":"write","app":"23277","action":"click","index":999,"force":true}` | `ok:false,"编号 999 超出 s3 的范围（0…43）。界面变了就重新 read。"` | 23 | 无 | PASS |
| B-13 | 异常·找不到 | `name:"不存在的按钮XYZ"` | 同上换 name | `ok:false,"在 s3 里没找到 role=* name=不存在的按钮XYZ。先 read 看当前界面。"` | 55 | 无 | PASS |

#### 3.1 四件套详情

**B-10/B-11 元素点击往返**
- 读快照：`{"id":80,"op":"read","app":"23277"}` → `snapshot=s1, pid=23277, title=未命名6`，节点 `[21] CheckBox "粗体" value="0"`。
- B-10 请求：`{"id":81,"op":"write","app":"23277","action":"click","name":"粗体","force":true}` → `{"data":{"target":"s1:21","action":"click","via":"axpress"},"ok":true}`；复测 `[21] CheckBox "粗体" value="1"`。
- B-11 请求：`{"id":83,"op":"write","app":"23277","action":"click","index":21,"force":true}` → `{"data":{"target":"s2:21","action":"click","via":"axpress"},"ok":true}`；复测 `value="0"`。
- 结论：**PASS**。`AXPress` 语义动作直达元素，不依赖坐标、不抬窗；name 与 index 两条解析路径都命中同一元素，状态往返正确。报错信息带快照 id、范围与重试提示，可读。

### B4. 输入：type / key / set_value

这一节测文本注入、按键和弦、直接设值。`type` 在无 bundle 靶上 pid 直投一次、在 TextEdit 元素上做中文+emoji 与 ASCII 复测；`key` 用 return / cmd+a / 方向键；`set_value` 直接写 TextArea。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B-14 | 输入·闸门 | `type` 到后台靶 pid，不带 force | `{"op":"write","pid":72135,"action":"type","text":"hello"}` | `ok:false, user_took_over`；靶无 `textChanged` | 24 | 无 | PASS |
| B-15 | 输入·pid 直投 | `type` + force 到后台靶 pid（不抢焦点路径） | 同上加 `"force":true` | `ok, typed:5, action:"type"`；**靶日志无 `textChanged`，前台仍豆包 32155 未变**——字没进靶（见 F1/F4） | 230 | 前台未抢 | FAIL |
| B-16 | 输入·中文/emoji | `type` 到 TextEdit TextArea `index:1`，`你好🌙测试` | `{"op":"write","app":"23277","action":"type","index":1,"text":"你好🌙测试","force":true}` | `ok, typed:5, target:"s5:1", value_after:""`；复测快照 TextArea 仍无 value（未插入） | 891 | 无 | FAIL |
| B-17 | 输入·ASCII | `type` 到同一 TextArea，`abc` | 同上 `text:"abc"` | `ok, typed:3, target:"s6:1", value_after:""`；复测仍空 | 911 | 无 | FAIL |
| B-18 | 设值·set_value | 直接写 TextArea `index:1` | `{"op":"write","app":"23277","action":"set_value","index":1,"text":"设定值ABC","force":true}` | `ok, target:"s7:1", value:"设定值ABC"`；复测 `[1] TextArea value="设定值ABC"`，中文保留 | 50 | 无 | PASS |
| B-19 | 按键·return | `key:"return"` 到 TextEdit | `{"op":"write","app":"23277","action":"key","key":"return","force":true}` | `ok, key:"return"`；复测 `TextArea value="设定值ABC⏎"`（换行已插入） | 843 | 无 | PASS |
| B-20 | 按键·和弦 | `key:"cmd+a"`、`key:"right"` | 两条 write | 均 `ok, key:"cmd+a" / "right"`；选区/光标位置 AX 不暴露，未外部复核 | 867 / 865 | 无 | PASS* |

#### 4.1 四件套详情

**B-15 pid 直投（未命中靶）**
- 请求：`{"id":91,"op":"write","pid":72135,"action":"type","text":"hello","force":true}`
- 返回：`{"data":{"typed":5,"action":"type"},"id":91,"ok":true}`
- 证据：`part-B-target.log` 无 `textChanged`；probe 测前测后 `front=32155,豆包`。返回 `typed=5` 但靶输入框仍空。
- 结论：**FAIL**。非影子模式下 `type` 不按 pid 路由（`typeIntoPid` 仅 `Shadow.shared.active` 分支调用），HID 字符事件打到前台应用；靶既未收到文字，前台也未被切换。

**B-16/B-17 type 未插入字符**
- B-16 请求：`{"id":97,"op":"write","app":"23277","action":"type","index":1,"text":"你好🌙测试","force":true}` → `typed:5, value_after:""`。
- B-17 请求：`{"id":99,"op":"write","app":"23277","action":"type","index":1,"text":"abc","force":true}` → `typed:3, value_after:""`。
- 证据：两条复测快照 `[1] TextArea` 均无 `value=`；而 B-18 `set_value` 同节点能读出 `value="设定值ABC"`，证明 AX 值回读链路正常、TextArea 确为可编辑第一响应者（B-19 return 换行也插入成功）。
- 结论：**FAIL**。`typeText` 的 Unicode -only 合成键事件（`virtualKey:0` + `keyboardSetUnicodeString`）未被 AppKit 编辑框接受为字符输入；ASCII、中文、emoji 全部未落字，但回包仍虚报 `typed` 字数。

**B-18 set_value**
- 请求：`{"id":101,"op":"write","app":"23277","action":"set_value","index":1,"text":"设定值ABC","force":true}`
- 返回：`{"data":{"target":"s7:1","action":"set_value","value":"设定值ABC"},"ok":true,"id":101}`
- 证据：复测 `[1] TextArea value="设定值ABC"`。
- 结论：**PASS**。AX 直接设值成功，返回值与落盘值一致，中文无乱码；`textChanged` 由 AppKit 在 AX 设值后触发（B-19 复测可见值提交）。

**B-19/B-20 按键**
- B-19 请求：`{"id":103,"op":"write","app":"23277","action":"key","key":"return","force":true}` → 复测 `value="设定值ABC⏎"`，说明真实键码 HID 事件确实作用到焦点控件。
- B-20：`cmd+a`、`right` 和弦均构造并回包成功；全选选区与光标移动方向无 AX 可读字段，记 PASS*。
- 结论：return **PASS**；和弦 **PASS***（事件已发、键码合法，选区状态不可外部观测）。

### B5. 滚动 scroll

这一节测 `dy=+300 / dy=-300 / dx=200` 的参数透传与符号；靶为后台无 bundle 进程。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B-21 | 滚动·下滚 | `dy:300` | `{"op":"write","pid":72135,"action":"scroll","dy":300,"force":true}` | `ok, dy:300, dx:0`；靶日志无 `scroll` 行（后台靶收不到 HID 滚动，事件投向前台） | 213 | 无 | PASS* |
| B-22 | 滚动·上滚 | `dy:-300` | 同上 `dy:-300` | `ok, dy:-300, dx:0`；靶无 `scroll` 行 | 236 | 无 | PASS* |
| B-23 | 滚动·横滚 | `dx:200`（不带 dy） | `{"op":"write","pid":72135,"action":"scroll","dx":200,"force":true}` | `ok, dx:200, dy:-300`；省略的 dy 取默认 −300（见 F5）；靶无 `scroll` 行 | 217 | 无 | PASS* |

#### 5.1 四件套详情

- 请求/返回：B-21 `{"id":110,...,"dy":300}` → `{"action":"scroll","dx":0,"dy":300}`；B-22 `id:111` `dy:-300`；B-23 `id:112` `dx:200`。
- 证据：`part-B-target.log` `grep scroll` 为空。代码 `scroll(dy:dx:)` 把入参直接装到 `wheel1=dy / wheel2=dx`（pixel 单位），符号按入参透传；本组在后台靶侧未能复核到 `scroll dy=/dx=` 日志行（HID 滚动投向当前前台窗口），符号正确性仅由代码路径与回包透传佐证，未在靶日志侧复核。
- 结论：**PASS***。参数透传正确；后台靶不接收 HID 滚动属预期（同 cursor/type 的前台投递口径）。

### B6. 焦点 focus

这一节测跨应用切换 frontmost 是否按预期改变、有无残留浮层；另测无 bundle 进程 pid-only focus 的行为。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| B-24 | 焦点·切换 | 豆包 → 文本编辑 | `{"op":"write","app":"23277","action":"focus","force":true}` | `ok, app:"文本编辑", pid:23277`；probe 前台 豆包32155 → 文本编辑23277 | 711 | 光标轻微位移，不可归因 | PASS |
| B-25 | 焦点·切回 | 文本编辑 → 访达 | `{"op":"write","app":"1646","action":"focus","force":true}` | `ok, app:"访达", pid:1646`；probe 前台 23277 → 1646 | 711 | 光标轻微位移，不可归因 | PASS |
| B-26 | 焦点·残留 | 切完后查浮层 | 截图 `docs/preview/test-B-target.png` 与全屏 `part-B` 现场 | 无 cu 指示条/预览小窗残留（`LAJI_CU_UI=0`）；菜单栏无额外面板 | — | 无 | PASS |
| B-27 | 焦点·pid-only | 只给 pid=72135（无 bundle 靶） | `{"op":"write","pid":72135,"action":"focus","force":true}` | `ok, pid:32155, app:"豆包"`——**pid 被忽略，聚焦成当前前台豆包**，未指向 72135（见 F2） | 113 | 前台未按预期改变 | FAIL |

#### 6.1 四件套详情

**B-24/B-25 焦点往返**
- B-24 请求：`{"id":121,"op":"write","app":"23277","action":"focus","force":true}` → `{"pid":23277,"app":"文本编辑","action":"focus"}`；probe `front=23277,文本编辑`。
- B-25 请求：`{"id":122,"op":"write","app":"1646","action":"focus","force":true}` → `{"action":"focus","app":"访达","pid":1646}`；probe `front=1646,访达`。
- 证据：两次 probe 前后台 pid 与回包一致；截图未见残留浮层。focus 含 `activate()` 后最长 0.6s 等待，单次 ~711ms，落在 500–1500ms「卡顿」档。
- 结论：**PASS**。bundle 应用间焦点切换正确，无浮层残留。

**B-27 pid-only focus 误路由**
- 请求：`{"id":123,"op":"write","pid":72135,"action":"focus","force":true}`
- 返回：`{"data":{"pid":32155,"app":"豆包","action":"focus"},"ok":true}`；probe 前台豆包 32155，靶 72135 未被激活。
- 结论：**FAIL**。`focus` 分支只解析 `app`（`findApp` 退化为前台应用），`rawPid` 被读取后未参与焦点选择；无 bundle 进程既不能被 `findApp` 命中，pid 直给也被静默忽略。

### B7. 失败项与边界问题

#### F1 `type` 的 Unicode 合成键插不进字，且虚报 typed 字数（P1）

> **归因更正（第 7.1 节复验）**：不是 AppKit 不接受 Unicode 合成键——在目标为前台的 TextEdit 上，同样的 `type` 能正常写入中文。真实原因是 `typeText` 固定投 `.cghidEventTap`、不看 `app`/`pid`，目标不是前台时字符落到前台应用或丢失。本条与 B-F2/F3/F4、D-F1、基线 F1 同源，统一按总表 F1 处理。
- 最小复现：
  ```bash
  /tmp/cu-targets/cu.sh /tmp/cu-in-B /tmp/cu-B-out.log '{"id":99,"op":"write","app":"23277","action":"type","index":1,"text":"abc","force":true}'
  # 复测 read：TextArea 仍无 value；回包却 typed:3
  ```
- 期望：ASCII / 中文 / emoji 按字数插入焦点编辑框，`value_after` 与实际内容一致。
- 实际：三类文字全部未落字，`value_after=""`；回包仍返回 `typed=文本.count`。同节点 `set_value` 能写入并回读，`key:return` 能插入换行，排除“控件不可编辑/未成为第一响应者”。
- 可能原因：`typeText`（helper.swift 284–300）用 `virtualKey:0` + `keyboardSetUnicodeString` 逐段投递 Unicode 事件；AppKit 编辑框不接受这种无真实键码的字符事件作为文本输入。真实键码路径 `pressChord`（318–346）可正常落字，可对照。
- 影响面：阻断主流程——任何依赖 `type` 填表单/对话的场景在原生 AppKit 应用上打不上字，且返回字数掩盖了失败。
- 修复优先级：**P1**。

#### F2 `focus` 忽略 pid，无 bundle 进程被静默聚焦成前台应用（P1）
- 最小复现：
  ```bash
  /tmp/cu-targets/cu.sh /tmp/cu-in-B /tmp/cu-B-out.log '{"id":123,"op":"write","pid":72135,"action":"focus","force":true}'
  # 回包 pid 为当前前台应用（32155 豆包），靶 72135 未被激活
  ```
- 期望：给 `pid` 时按 pid 激活对应进程；找不到应报错，而不是退化成前台应用。
- 实际：`focus` 分支（helper.swift 608–611）只取 `app`，`rawPid`（597–598）解析后未用于焦点选择；`findApp(nil)` 返回前台应用，于是静默激活前台。无 bundle 进程 `read`/快照同样不可用（`read app:72135` 回 `没有找到 72135。先 list_apps。`）。
- 可能原因：焦点分支没有像 `click_at` 那样把 `rawPid` 作为 `NSRunningApplication(processIdentifier:)` 的兜底；无 bundle 进程不在 `runningApps()` 列表里。
- 影响面：降级可用——对 bundle 应用 focus 正常；对命令行拉起的小工具/测试靶会切错窗口且不报错，存在把前台切到非预期应用的风险。
- 修复优先级：**P1**。

#### F3 cursor 路径对 pid-only 无 bundle 靶不抬窗，真实鼠标事件落到遮挡上层窗口（P1 隐患）
- 最小复现：
  ```bash
  /tmp/cu-targets/cu.sh /tmp/cu-in-B /tmp/cu-B-out.log '{"id":51,"op":"write","pid":72135,"action":"click_at","x":780,"y":440,"via":"cursor","force":true}'
  # 回包 ok via:cursor；靶日志无 mouseDown/buttonPressed，事件落在遮挡窗口
  ```
- 期望：cursor 真实点击前先把靶窗口抬到前台（`bringFront`），保证事件落到靶上。
- 实际：坐标 cursor 分支的 `bringFront()`（603–605）内部 `if let a = app`，pid-only 时 `app=nil`，抬窗被跳过；`clickAt` 直接把 HID 鼠标事件投到坐标处的最上层窗口。本组靶被并行窗口遮挡，rightclick/doubleclick/click 的 cursor 事件均未达靶（B-05/B-08/B-09 靶日志无对应事件）。
- 可能原因：`app` 仅由 `findApp(appQuery)` 解析，pid 未兜底构造 `NSRunningApplication`；与 F2 同一根因。
- 影响面：阻断边界——后台/遮挡靶上的 cursor 点击存在误触上层窗口的风险；AX 路径不受影响（不走光标、不抬窗）。
- 修复优先级：**P1**（至少在 pid 可解析时用 `NSRunningApplication(processIdentifier:)` 兜底抬窗；抬不起来时应报错而不是往遮挡窗口点）。

#### F4 非影子模式 `type` 不按 pid 路由，后台 pid 直投不可用（P2）
- 最小复现：`{"op":"write","pid":72135,"action":"type","text":"hello","force":true}`（B-15）。
- 期望：后台 pid 直投到靶输入框，不切换前台、不打断用户正在打的字。
- 实际：`typeIntoPid`（304–316，`postToPid`）只在 `Shadow.shared.active` 分支调用（622–633）；非影子模式一律 `bringFront()` + HID `typeText`，pid 仅用于闸门判断，不参与事件路由。
- 可能原因：后台直投路径只接进了影子桌面分支，普通前台模式未复用。
- 影响面：降级可用——前台场景受 F1 影响；后台场景当前没有不抢焦点的注入通道。
- 修复优先级：**P2**。

#### F5 `scroll` 省略 dy 默认 −300，默认值口径易误解；后台靶收不到 HID 滚动（P2）
- 最小复现：`{"op":"write","pid":72135,"action":"scroll","dx":200,"force":true}`（B-23），回包 `dx:200, dy:-300`。
- 期望：省略的滚动分量默认 0；或在回包/文档里写明默认方向。
- 实际：`dy = args["dy"] as? Int ?? -300`（659），只传 dx 时仍带 dy=−300。另：HID 滚动事件投向当前前台窗口，后台靶日志无 `scroll` 行，符号未能在靶侧复核。
- 可能原因：默认值沿用了「向下滚一格」的初始值，未与 dx 默认 0 对齐。
- 影响面：仅边界——横滚调用会夹带一次未声明的上滚。
- 修复优先级：**P2**。

### B8. 口径与未覆盖项

- 计时：本组每条 op 取单次墙钟（`cu.sh` 的 `elapsed_ms`），未按 spec 做同 op 5 次 p50。量级参考：AX/元素点击 139–148ms（丝滑–可用档）；`key`/`focus` 710–870ms（含 `activate` 后 0.6s 等待，卡顿档）；cursor/scroll 213–279ms（可用档）。
- 未在靶侧复核：cursor/scroll/后台 type 的事件落点与滚动符号——受并行窗口遮挡与 HID 前台投递口径限制；相关用例记 PASS* 或 FAIL，未推测为通过。
- 已知边界（非缺陷）：无 bundle 进程不进 `NSWorkspace`，`list_apps/get_app/read` 看不到，write 只能用 pid；本组靶的元素级操作因此改在 TextEdit 上完成。
- 未执行：shadow 桌面包内的抬窗豁免、影子屏坐标点击、预览小窗附着/ detach、CDP 通道（其他组负责）。


## 3. CDP 通道

> 被测：`crates/laji-tools/bin/laji-cu` v0.1.0（未重新编译），macOS 27.2.1。
> 本组独占 FIFO `/tmp/cu-in-C` 与日志 `/tmp/cu-C-*.log`；原始回包存档：`docs/preview/part-C-raw-out.log`、`docs/preview/part-C-raw-err.log`（55 条回包，stderr 仅一行 `ready`，无堆栈）。
> 边界：只测 `op:"cdp"` 这一层（status / enable / read / click / type / key / eval）；未碰 AX 点击、shadow、截图预览、冷启动枚举。未重启/接管用户的 Chrome（pid 3466）与用户 Electron（9333 端口，pid 56169）。
> 自有实例：测试页 `file:///tmp/cu-cdp-C/page.html`；自有 Chrome pid **63266**，调试端口 **9411**，独立 profile `/tmp/cu-cdp-C/profile`；enable 用自有 Electron，旧 pid 71175 → 重启后 pid **71487**、随机端口 **64825**。

**一句话结论：CDP 主链路可用，DOM 读取 / 按选择器点击 / 原生输入框与富文本写入 / 标量 eval / Promise 取值均实测通过，异常输入不崩、后续请求照常；但有 2 个 P1（结构化 eval 返回值失真、合成按键不触发浏览器默认动作）和 3 个 P2 边界，无 P0 阻断项。**

> 计时口径：单次 op 一次 WebSocket 握手 + 一条 `Runtime.evaluate`。`status` 连做 5 次 p50=253ms（min 250 / max 258），`read` 连做 5 次 p50=256ms（min 251 / max 261），均落在 150–500ms「可用」档，未达 <150ms 丝滑档；`enable` 467ms 含应用重启与端口等待。
> 被测期间 `status.paused=true`，前台应用为豆包（pid 32155）；本组 mutating 目标均为非前台的自有 Chrome，闸门未拦截（符合「别的应用在前台时放行」的设计）。CDP 走 DOM，全程未移动系统光标、未抢占前台。

### C1. status：带端口 / 未带端口

这一节测端口发现与目标枚举：按 pid 指定自有 Chrome 应识别到 9411 与 page 目标；打到未开调试端口的原生应用应回 `enabled:false` + 可读 hint，不报错不崩。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C-01 | status | 按 pid 查带端口的自有 Chrome | `{"op":"cdp","action":"status","pid":63266}` | `enabled:true, port:9411, targets:1, electron:false`，title=`cu-cdp-C 测试页`，url=`file:///tmp/cu-cdp-C/page.html` | 210 | 无 | PASS |
| C-02 | status | 打到未开端口的原生应用（计算器 pid 70039） | `{"op":"cdp","action":"status","pid":70039}` | `enabled:false, electron:false`，hint=`这个应用没开调试端口。用 cdp action=enable app=计算器 重启一次它…` | 290 | 无 | PASS |
| C-03 | status | status 重复稳定性（5 次） | `…"action":"status","pid":63266` ×5 | 5 次均 `enabled:true, port:9411`；p50=253（250–258） | 253 | 无 | PASS |

#### 四件套：C-01 带端口 status

- 请求 JSON：`{"id":10,"op":"cdp","action":"status","pid":63266}`
- 返回 JSON：
```json
{"data":{"title":"cu-cdp-C 测试页","url":"file:///tmp/cu-cdp-C/page.html","app":"Google Chrome","targets":1,"pid":63266,"electron":false,"port":9411,"enabled":true},"id":10,"ok":true}
```
- 证据：`docs/preview/part-C-raw-out.log`（id=10 行）；`curl http://127.0.0.1:9411/json/list` 中 type=page 的目标即该 file:// 页面。
- 结论：PASS。端口从进程命令行 `--remote-debugging-port=9411` 识别，targets 计数只过滤 `type=="page"`，扩展后台页 / service worker 不计入。

#### 四件套：C-02 未带端口 status

- 请求 JSON：`{"id":21,"op":"cdp","action":"status","pid":70039}`
- 返回 JSON：
```json
{"data":{"pid":70039,"enabled":false,"electron":false,"hint":"这个应用没开调试端口。用 cdp action=enable app=计算器 重启一次它，之后就能按 DOM 点了。","app":"计算器"},"ok":true,"id":21}
```
- 证据：同上日志 id=21 行；回包 `ok:true`，未抛 CDP 连接错误。
- 结论：PASS。未开端口路径不连 WebSocket，直接回降级状态与引导 hint。

### C2. enable：重启应用并带上调试端口

这一节只对自有、未带端口的 Electron（pid 71175，加载测试页、独立 user-data-dir）做 enable，验证旧进程退出、新进程自动开调试端口且 status 可达；同时记录重启耗时与页面是否恢复。**未对任何用户/他人实例调用 enable。**

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C-04 | enable | 重启前 status（应 enabled:false） | `{"op":"cdp","action":"status","pid":71175}` | `enabled:false, electron:true, app:Electron` | 340 | 无 | PASS |
| C-05 | enable | 按 pid 字符串 enable 自有 Electron | `{"op":"cdp","action":"enable","app":"71175"}` | `restarted:true, enabled:true, port:64825, pid:71487, targets:1`；title 空，url 为 `default_app.asar/index.html` | 467 | 无（仅重启自有实例） | PASS*（见 F3） |
| C-06 | enable | 重启后按新 pid status 复核 | `{"op":"cdp","action":"status","pid":71487}` | `enabled:true, port:64825, targets:1, electron:true`；旧 pid 71175 已退出 | 345 | 无 | PASS |

#### 四件套：C-05 enable 重启

- 请求 JSON：`{"id":31,"op":"cdp","action":"enable","app":"71175"}`
- 返回 JSON：
```json
{"ok":true,"data":{"title":"","targets":1,"url":"file:///Users/lucongming/workspace/aha/laji/node_modules/electron/dist/Electron.app/Contents/Resources/default_app.asar/index.html","app":"Electron","restarted":true,"pid":71487,"enabled":true,"port":64825},"id":31}
```
- 证据：`ps -p 71175` 已无进程；`ps -p 71487 -o command=` 为 `…/MacOS/Electron --remote-debugging-port=0`；真实端口 64825 由 userDataDir 下 `DevToolsActivePort` 回读。
- 结论：PASS*。重启链路通：terminate 旧进程 → 以 `--remote-debugging-port=0` 拉起 → 等端口文件更新并确认有 page 目标后返回。**保留项：原测试页与原 user-data-dir 未恢复**（详见 F3）。
- 备注：`enable` 仅对 Electron 生效；非 Electron 应用会回「不是 Electron 应用，没有 CDP 可开」（代码路径，本次未单独构造非 Electron enable 用例）。

### C3. read：DOM 编号树与选择器

这一节验证 `text` 行数与 `selectors` 长度一致，关键控件（`button#go`、`input#inp`、`textarea#ta`、`div#ce` contenteditable）都能被列出并给出可复用选择器。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C-07 | read | 读自有 Chrome 测试页 DOM | `{"op":"cdp","action":"read","pid":63266}` | `rows:10`，`text` 10 行，`selectors` 10 条，长度一致；含 `button#go`/`input#inp`/`textarea#ta`/`div#ce` | 265 | 无 | PASS |
| C-08 | read | read 重复稳定性（5 次） | 同上 ×5 | 行结构稳定；p50=256（251–261） | 256 | 无 | PASS |

#### 四件套：C-07 read

- 请求 JSON：`{"id":40,"op":"cdp","action":"read","pid":63266}`
- 返回 `text`（10 行）与 `selectors`（10 条，按下标对齐）：

| index | role | label | selector |
| --- | --- | --- | --- |
| 0 | button | 点我变 clicked | `button#go` |
| 1 | textfield | 写点中文 | `input#inp` |
| 2 | textfield | 多行中文 | `textarea#ta` |
| 3 | div | 编辑前文本 | `div#ce` |
| 4 | button | 列表项 A | `ul#list>button.item:nth-child(1)` |
| 5 | button | 列表项 B | `ul#list>button.item:nth-child(2)` |
| 6 | button | 列表项 C | `ul#list>button.item:nth-child(3)` |
| 7 | button | 记录告警标记… | `button#alertBtn` |
| 8 | textfield | 按键录制框 | `input#kbin` |
| 9 | button | 提交 | `button#submitBtn` |

- 证据：`docs/preview/part-C-raw-out.log` id=40 行；`rows=10` 与两行数组长度均为 10。
- 结论：PASS。编号只在本次快照内有效（实现上 index/name 解析时会重新探一次 DOM，见 C-09）。

### C4. click：selector / index / name 三种命中方式

这一节先按 selector 点 `#go`，用 eval 读回 `#out` 文本核对；再按 index 与 name 各点一个列表项，用页面计数数组核对命中对象。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C-09 | click | selector 点 `#go`，eval 读回 `#out` | click `selector:"#go"`；eval `document.getElementById("out").textContent` | 点前 `初始` → 点后 `clicked`；click result `{ok:true,tag:BUTTON,name:"点我变 clicked"}` | 247 / 259 | 无（DOM focus，未抢光标） | PASS |
| C-10 | click | index=4 点「列表项 A」 | `{"action":"click","index":4}` | result `{ok:true,tag:BUTTON,name:"列表项 A"}`，selector=`ul#list>button.item:nth-child(1)` | 256 | 无 | PASS |
| C-11 | click | name 模糊匹配「列表项 C」 | `{"action":"click","name":"列表项 C"}` | result `{ok:true,name:"列表项 C"}`，selector=`…:nth-child(3)` | 261 | 无 | PASS |
| C-12 | click | 列表点击计数复核 | eval `JSON.stringify(window.__itemClicks)` | `["列表项 A","列表项 C"]`，与 index/name 两次命中一一对应 | 234 | 无 | PASS |
| C-13 | click | 告警标记按钮 | click `selector:"#alertBtn"`；eval `String(window.__alertFired)` | result ok；读回 `"yes"` | 264 / 263 | 无 | PASS |

#### 四件套：C-09 点击 selector

- 请求 JSON：`{"id":51,"op":"cdp","action":"click","pid":63266,"selector":"#go"}`
- 返回 JSON：
```json
{"id":51,"data":{"title":"cu-cdp-C 测试页","targets":1,"electron":false,"app":"Google Chrome","pid":63266,"result":"{\"ok\":true,\"tag\":\"BUTTON\",\"name\":\"点我变 clicked\"}","enabled":true,"selector":"#go","port":9411},"ok":true}
```
- 证据：点前 eval（id=50）value=`初始`；点后 eval（id=52）value=`clicked`，均为页面真实 DOM 文本。
- 结论：PASS。点击走 `el.click()`（DOM 语义点击），不经过坐标、不移动系统光标。

#### 四件套：C-10 / C-11 index 与 name 命中

- 请求 JSON：`{"id":53,"op":"cdp","action":"click","pid":63266,"index":4}`；`{"id":54,"op":"cdp","action":"click","pid":63266,"name":"列表项 C"}`
- 复核 eval：`{"id":55,…,"text":"JSON.stringify(window.__itemClicks)"}` → value=`["列表项 A","列表项 C"]`
- 结论：PASS。index 命中第 4 行、name 大小写不敏感包含匹配命中第三项；`__itemClicks` 数组证明触发的是对应按钮的监听，而非点错行。

### C5. type：input / textarea / contenteditable

这一节往原生 input、textarea 各写一段中文（含换行），用 eval 读回 value 核对；再往 contenteditable 走 `insertText` 路径写入并读回 innerText。测试页为**原生非受控**组件，未接 React 状态。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C-14 | type | 写 `#inp`（中文） | `{"action":"type","selector":"#inp","text":"你好，CDP 通道"}` | result value=`你好，CDP 通道`，typed=9 | 256 | 无 | PASS*（见 F-受控组件未覆盖） |
| C-15 | type | 写 `#ta`（中文+换行） | `{"action":"type","selector":"#ta","text":"多行第一行\n多行第二行"}` | result value=`多行第一行\n多行第二行`，typed=11 | 253 | 无 | PASS*（同上） |
| C-16 | type | eval 读回 input/textarea | eval 取 `inp.value` / `ta.value` | 与写入逐字一致，换行保留 | 259 | 无 | PASS |
| C-17 | type | 写 `#ce`（contenteditable） | `{"action":"type","selector":"#ce","text":"富文本写入成功"}` | 走 selectAll + `insertText`，result value=`富文本写入成功` | 256 | 无 | PASS |
| C-18 | type | eval 读回富文本 | eval `document.getElementById("ce").innerText` | `富文本写入成功`，旧文本「编辑前文本」被替换 | 261 | 无 | PASS |

#### 四件套：C-16 读回核对

- 请求 JSON：`{"id":62,"op":"cdp","action":"eval","pid":63266,"text":"JSON.stringify({inp:document.getElementById(\"inp\").value, ta:document.getElementById(\"ta\").value})"}`
- 返回 value：`{"inp":"你好，CDP 通道","ta":"多行第一行\n多行第二行"}`
- 结论：PASS。input/textarea 用原型 value setter 赋值并补发 `input`/`change` 事件；换行在 textarea value 中保留。
- 保留项：未在真实 React 受控组件上验证（native setter 绕过 React value tracker 后补发的 `input` 事件能否被受控状态采纳），见「未执行清单」。

### C6. key：修饰键 / return / esc

这一节先聚焦 `#kbin`，发 `cmd+a`、覆盖写入、`return`、`esc`，用页面 keydown 记录对象核对按键名与修饰键标记，并用表单提交计数核对 return 是否生效。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C-19 | key | `cmd+a` 到聚焦的输入框 | `{"action":"key","key":"cmd+a"}` | 事件落到 `INPUT#kbin`；`__lastKey={key:"a",meta:true,shift:false,alt:false,ctrl:false,target:"kbin"}` | 253 / 231 | 无 | PASS*（见 F2） |
| C-20 | key | 覆盖写入后 `return` | type `覆盖文本`；`{"action":"key","key":"return"}` | 事件记录 `key:"Enter",target:"kbin"`；**表单 `__submit` 仍为 0** | 259 / 249 / 258 | 无 | PASS*（见 F2） |
| C-21 | key | `esc` | `{"action":"key","key":"esc"}` | `__lastKey={key:"Escape",…,target:"kbin"}` | 231 / 232 | 无 | PASS*（见 F2） |

#### 四件套：C-20 return 未触发提交

- 请求 JSON：`{"id":75,"op":"cdp","action":"key","pid":63266,"key":"return"}`
- 返回 JSON：
```json
{"id":75,"ok":true,"data":{"…","result":"{\"ok\":true,\"target\":\"INPUT\",\"key\":\"Enter\"}","port":9411}}
```
- 复核 eval（id=76）value：`{"submit":0,"last":{"key":"Enter","meta":false,"shift":false,"alt":false,"ctrl":false,"target":"kbin"},"val":"覆盖文本"}`
- 结论：PASS*。按键名与修饰键分发正确；但合成 `KeyboardEvent` 不触发浏览器默认动作，表单未提交（详见 F2）。

### C7. eval：取值 / 对象数组 / undefined / 语法错误 / Promise / 运行时异常

这一节覆盖标量取值、结构化返回、undefined、语法错误、Promise await、运行时抛错；语法错误与抛错必须回可读 error 且不崩，随后请求照常。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C-22 | eval | 数值表达式 | `text:"1+2*3"` | value=`7` | 260 | 无 | PASS |
| C-23 | eval | 字符串拼接 | `text:"\"str-\"+\"ab\""` | value=`str-ab` | 261 | 无 | PASS |
| C-24 | eval | 返回对象 | `text:"({a:1,b:[2,3]})"` | value 为 ObjC 调试描述 `{a = 1; b = (2, 3);}`，非 JSON | 262 | 无 | FAIL（见 F1） |
| C-25 | eval | 返回数组（含 bool/null） | `text:"[1,\"x\",true,null]"` | value=`(1, x, 1, "<null>")`；true→1、null→`"<null>"` | 255 | 无 | FAIL（见 F1） |
| C-26 | eval | undefined | `text:"void 0"` | value=`""`（NSNull 归一为空串） | 252 | 无 | PASS |
| C-27 | eval | 语法错误 | `text:"function ( {{{"` | `ok:false,error:"页面里这段 JS 抛了：SyntaxError: Function statements require a function name"` | 254 | 无 | PASS |
| C-28 | eval | Promise 异步取值 | `text:"Promise.resolve(7*6)"` | `awaitPromise:true` 生效，value=`42` | 256 | 无 | PASS |
| C-29 | eval | 运行时抛错 | `text:"(()=>{throw new Error(\"boom\")})()"` | `ok:false,error:"Error: boom …at <anonymous>:1:13…"`，带堆栈 | 257 | 无 | PASS |
| C-30 | eval | 异常后存活复核 | 再发 `status`（id=95） | 回包正常 `enabled:true`，helper 未崩 | 261 | 无 | PASS |

#### 四件套：C-28 Promise

- 请求 JSON：`{"id":86,"op":"cdp","action":"eval","pid":63266,"text":"Promise.resolve(7*6)"}`
- 返回 JSON：
```json
{"ok":true,"data":{"title":"…","targets":1,"value":"42",…,"port":9411},"id":86}
```
- 结论：PASS。`Runtime.evaluate` 带 `awaitPromise:true`，已 resolve 的 Promise 能取到结果；未构造长时间 pending 的 Promise 用例。

#### 四件套：C-24 / C-25 结构化返回失真（F1 证据）

- 对象回包 value：`{\n    a = 1;\n    b =     (\n        2,\n        3\n    );\n}`
- 数组回包 value：`(\n    1,\n    x,\n    1,\n    "<null>"\n)`
- 结论：FAIL（局限）。标量（number/string/undefined 空串）路径正确；对象/数组未做 JSON 回写，且 boolean、null 在字符串化中失真。

### C8. 错误路径与健壮性

这一节验证不存在的选择器、越界 index、错误 action、未知 op、缺目标参数五条路径：不崩、回包可读、后续请求正常。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C-31 | 异常 | 不存在的 selector（click） | `{"action":"click","selector":"#nope-xyz-123"}` | 顶层 `ok:true`，`result=`{"ok":false,"err":"选择器没命中"}`` | 261 | 无 | PASS*（见 F4） |
| C-32 | 异常 | 越界 / 过期 index | `{"action":"click","index":999}` | `ok:false,error:"index 999 不在这次 DOM 快照里（一共 10 个）。重新 read 一次。"` | 252 | 无 | PASS |
| C-33 | 异常 | 错误 cdp action | `{"action":"frobnicate","pid":63266}` | `ok:false,error:"不认识的 cdp action frobnicate。可用：status / enable / read / click / type / key / eval"` | 259 | 无 | PASS |
| C-34 | 异常 | 未知 op | `{"op":"nope"}` | `ok:false,error:"不认识的 op nope。可用：status / list_apps / get_app / read / write / screenshot / shadow / cdp / resume"` | 23 | 无 | PASS |
| C-35 | 异常 | 缺 pid/app 的 status | `{"action":"status"}` | 静默回退前台应用（豆包 32155），回 `enabled:false` + hint | 345 | 无 | PASS*（见 F5） |
| C-36 | 异常 | 全部错误路径后存活 | 复核 `status pid=63266` | `enabled:true,port:9411`，回包正常；stderr 无堆栈 | 261 | 无 | PASS |

### C9. 失败项与边界

#### F1 eval 返回对象/数组时不是 JSON，且 boolean/null 失真
- 最小复现：`{"id":1,"op":"cdp","action":"eval","pid":63266,"text":"({a:1,b:[2,3]})"}`；`{"id":2,"op":"cdp","action":"eval","pid":63266,"text":"[1,\"x\",true,null]"}`
- 期望：`returnByValue:true` 下，结构化结果应以可解析 JSON 字符串返回（键带引号、`true/false/null` 原样保留）。
- 实际：对象回成 ObjC 字典描述 `{a = 1; b = (2, 3);}`；数组回成 `(1, x, 1, "<null>")`，`true` 变 `1`、`null` 变 `"<null>"`。
- 可能原因：`cdpEvaluate` 拿到 `result.value`（Any）后，`opCdp` 直接 `"\(raw)"` 字符串化 `NSDictionary/NSArray`，未再走 `JSONSerialization` 回写。
- 影响面：降级可用。标量取值正常；上层模型解析结构化结果时需猜格式，布尔与空值语义丢失。
- 修复优先级：P1。

#### F2 key 只发合成 KeyboardEvent，不触发浏览器默认动作
- 最小复现：先 `eval document.getElementById("kbin").focus()`，再 `{"op":"cdp","action":"key","pid":63266,"key":"return"}`；表单 `submit` 监听计数 `window.__submit` 仍为 0。
- 期望：`return` 提交表单、`cmd+a` 真正全选文本、`esc` 触发默认退出/关闭行为。
- 实际：keydown/keyup 被页面监听收到（key 名与 meta/shift/alt/ctrl 标记正确），但默认动作未发生——表单不提交、不产生文本选择；事件 `isTrusted=false`。
- 可能原因：key 分支用 `el.dispatchEvent(new KeyboardEvent(...))` 合成派发，未走 CDP `Input.dispatchKeyEvent`（原生按键通道）。
- 影响面：降级可用。页面自绑的 keydown 快捷键可用；依赖浏览器/控件默认行为（提交、全选、Esc 关闭浮层等）不可靠。
- 修复优先级：P1。

#### F3 enable 重启后不恢复原页面 / 启动参数 / 用户目录
- 最小复现：自有 Electron（71175，加载 `/tmp/cu-cdp-C/page.html`，`--user-data-dir=/tmp/cu-cdp-C/eprof`）→ `{"op":"cdp","action":"enable","app":"71175"}`。
- 期望：重启后回到原应用上下文（至少保留目标页面或原启动参数）。
- 实际：旧进程 terminate，新进程 71487 命令行仅 `--remote-debugging-port=0`，打开 Electron `default_app.asar` 欢迎页；原页面、user-data-dir、主进程参数全部丢失。重启本身 467ms 内完成、端口与 status 可达。
- 可能原因：`cdpEnable` 只传 `["--remote-debugging-port=0"]`，未继承原可执行参数、工作目录与页面；Electron 调试端口只能启动时给，不可热开，重启是已知代价。
- 影响面：仅边界。enable 会关闭窗口是已声明行为；但「页面/会话不恢复」应在回包或引导提示中写明，避免上层误以为上下文延续。
- 修复优先级：P2。

#### F4 选择器未命中时顶层仍 `ok:true`，错误藏在 `result.ok=false`
- 最小复现：`{"op":"cdp","action":"click","pid":63266,"selector":"#nope-xyz-123"}`
- 期望：未命中应回 `ok:false` 或在数据中显式 `hit:false`，与顶层成功区分。
- 实际：顶层 `ok:true`，`result` 为 `{"ok":false,"err":"选择器没命中"}`；type 路径同构。
- 可能原因：探针 JS 内部把未命中包成 `JSON.stringify({ok:false,…})` 返回，`opCdp` 原样放入 `head["result"]`，未检查内层 `ok`。
- 影响面：降级可用。不崩；调用方只看顶层 `ok` 会误判点击/输入成功。
- 修复优先级：P2。

#### F5 缺 pid/app 时静默回退前台应用
- 最小复现：`{"op":"cdp","action":"status"}`（不带 pid、不带 app）
- 期望：未指定目标时明确报「请先 list_apps 或给 pid/app」。
- 实际：`findApp(nil)` 返回当前前台应用（本次豆包 32155），对其查端口回 `enabled:false` + hint。
- 影响面：仅边界。读类无害；若后续 mutating 请求漏传目标，存在落到前台应用的风险（代码注释已意识到 pid 优先）。
- 修复优先级：P2。

### C10. 未执行 / 未覆盖清单

- **端口有但无 page 目标**（`端口 N 上还没有页面，应用可能还在启动`）分支：未专门构造一个只有后台目标、没有 page 的调试端口实例；为避免再起多余实例或碰到他人端口，该错误路径未触发。
- **paused 闸门 `user_took_over`**：本次 `paused=true` 但目标 Chrome 非前台，mutating 放行；未主动对前台应用发 mutating 去构造拦截场景（按边界不抢用户正在用的窗口）。
- **React 受控组件 type**：测试页为原生非受控 input/textarea；受控组件下 native setter + 补发 `input/change` 能否被 React 状态采纳，未验证。
- **原生 alert/confirm 对话框**：页面刻意只记录标记、不弹原生对话框（避免阻塞调试器导致后续 evaluate 挂起）；对话框弹出后的 CDP 行为未测。
- **长时间 pending 的 Promise**：只验证了已 resolve 的 Promise；未测挂起 Promise 在 8s 超时下的表现。


## 4. 影子桌面 shadow、截图与预览小窗

> 被测：`crates/laji-tools/bin/laji-cu` v0.1.0（未重新编译），macOS 27.2.1，主屏 1920×1080；虚拟屏 1440×900 @(-1440,0)，由 shadow 首次 `on` 时创建、全部 `off` 后销毁。
> 本组独占 FIFO `/tmp/cu-in-D` 与日志 `/tmp/cu-D-*.log`；原始回包存档：`docs/preview/part-D-raw-out.log`、`docs/preview/part-D-raw-err.log`；截图：`docs/preview/test-D-02-*.png`、`test-D-06-electron-on.png`、`test-D-07-*.png`、`test-D-10-*.png`。
> 边界：只测 `shadow`（on/off/off_all/status）、`screenshot` 与截图触发的预览小窗（340/720 两档、残留）；未碰 CDP、write 输入原语矩阵、冷启动枚举（其他组负责）。机器上另有 A/B/C/seed 等并行实例，未按名字 pkill，未关任何他人窗口、未把他人窗口搬进影子屏。
> 自有靶：两个原生「计算器」实例 pid **70031**（后台）、**70039**（前台），基线窗口 `510,508,230×408`；对照 Electron「Zaomeng AI」pid **39825**（只测 shadow 往返，未动其内容）；截图对照 Chrome pid **3466**、文本编辑 pid **23277**（他人测试文稿，仅截图）。

**一句话结论：shadow 进/出/多窗 off_all/kill -9 状态兜底主链路可用且窗口都能回原位；screenshot 落盘、尺寸校验通过；预览小窗附着、不叠窗、右下角定位符合预期。发现 5 个 P2（pid 被 read/write 忽略、报错文案不准、影子屏内 cursor 兜底不可达、截图越界静默回退全屏、⤢ 放大入口本轮无法外部触发）和 1 个残留观察项；未发现 P0/P1。**

> 环境归因：测期间前台在豆包/文本编辑/计算器/Electron/Chrome 间频繁切换，`status.paused` 反复在 true/false 间翻（人一碰鼠标即暂停）。暂停态预览小窗按设计保持不消失，因此「6 秒空闲自动收」的干净时长本轮未能在无人工打扰下复测；凡不可外部复核的项均记 PASS*，不推测为通过。

### D1. shadow status 与搬进影子屏

这一节测初始态回包，以及 `shadow on` 后窗口是否真的离开用户主屏；进出均用 `CGWindowList`（`/tmp/cu-targets/winlist`）与 `screencapture -x` 全屏截图做外部复核，不只信驱动回包。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| D-01 | shadow·status | 初始态应 `shadow:false, display:0` | `{"op":"shadow","action":"status"}` | `ok, {"shadow":false,"display":0}` | 24 | 无 | PASS |
| D-02 | shadow·on | 把计算器 70031 搬进虚拟屏，外部复核离开主屏 | `{"op":"shadow","action":"on","app":"70031"}` | `ok, shadow:true, pid:70031, display:72, bounds:[-1440,0,1440,900], restore_to:[510,508,230,408]`；winlist 外部复核窗口 `-1420,40,230×408`（负坐标区）；全屏截图主屏已无该窗；另一计算器 70039 留在 `510,508` 未被搬动；证据 `test-D-02-pre.png` / `test-D-02-after-on.png` | 795 | 无 | PASS |

#### 1.1 四件套详情

**D-02 搬进影子屏（外部复核）**
- 请求：`{"id":6,"op":"shadow","action":"on","app":"70031"}`
- 返回：`{"ok":true,"id":6,"data":{"bounds":[-1440,0,1440,900],"app":"计算器","shadow":true,"display":72,"restore_to":[510,508,230,408],"pid":70031}}`
- 证据：
  - `winlist` 测前：`pid=70031 bounds=510,508,230x408`；测后：`pid=70031 bounds=-1420,40,230x408`。
  - 全屏截图 `test-D-02-after-on.png`：主屏中央仅可见 70039 一台计算器，70031 已不在用户屏幕；`test-D-02-pre.png` 为搬入前基线。
  - 回包 `restore_to` 与测前 bounds 完全一致（`510,508,230,408`）。
- 结论：**PASS**。首次 `on` 含虚拟屏创建（795ms，含造屏）；窗口位置、尺寸由进屏前快照记录，供退出时复原。

### D2. 影子屏内点击闸门

已知规则：shadow 开着时，`click_at` 走 cursor 路径会把系统光标搬到看不见的屏上，不带 `force` 应拒点。本节分别对「影子屏内靶」和「主屏靶」验证拦截与放行。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| D-03a | 闸门·影子靶 | 影子屏内靶 `via=cursor`，不带 force | `{"op":"write","pid":70031,"action":"click_at","x":-1300,"y":200,"via":"cursor"}` | `ok:false,"这个坐标上没能按下去：目标应用没暴露无障碍元素…改用 via=cursor 会挪光标真点。"`（AX 未命中即抛出，未走到 shadow 闸门文案，见 F3） | 26 | 无 | PASS* |
| D-03b | 闸门·主屏靶 | 主屏靶 70039 `via=cursor`，不带 force | `{"op":"write","pid":70039,"action":"click_at","x":600,"y":700,"via":"cursor"}` | `ok:false,"影子桌面开着，坐标点会把系统光标搬到那块看不见的屏上，你的鼠标就没了。这里用 index / name 按元素点；确实要点坐标就传 force=true。"`；光标未动 | 23 | 无 | PASS |
| D-03c | 闸门·影子靶 | 影子屏内靶 `via=cursor` + `force:true` | 同上加 `"force":true` | 仍回 D-03a 同一条 AX 失败错误；`force` 未能走到 cursor 兜底（见 F3） | 55 | 无 | PASS* |
| D-03d | 闸门·放行 | 主屏靶 `via=cursor` + `force:true` | 同上加 `"force":true` | `ok, action:"click_at", at:[600,700], via:"cursor"`；光标落在主屏点击点 | 293 | 光标在主屏点击点 | PASS |

#### 2.1 四件套详情

**D-03b 闸门拒点（原文留存）**
- 请求：`{"id":10,"op":"write","pid":70039,"action":"click_at","x":600,"y":700,"via":"cursor"}`
- 返回：`{"ok":false,"id":10,"error":"影子桌面开着，坐标点会把系统光标搬到那块看不见的屏上，你的鼠标就没了。这里用 index / name 按元素点；确实要点坐标就传 force=true。"}`
- 证据：23ms 返回，`winlist` 两窗口 bounds 未变，未合成鼠标事件。
- 结论：**PASS**。shadow 活跃期间全局拦 cursor 坐标点，提示文案与设计一致；`force:true` 可盖过闸门（D-03d）。

**D-03c 影子屏靶 force 仍走不到 cursor**
- 请求：`{"id":11,"op":"write","pid":70031,"action":"click_at","x":-1300,"y":200,"via":"cursor","force":true}`
- 返回：`{"ok":false,"id":11,"error":"这个坐标上没能按下去：…"}`。
- 结论：**PASS***，见 F3——影子屏内目标被 `backgroundOK` 放行后，cursor 兜底分支被 AX 失败错误提前截断，`force` 在这条路径上不生效。

### D3. shadow off 与 off_all

这一节测单窗退出复原、两窗同时进出；每条结束后用 winlist 核对 bounds 回到原位、`status` 归零。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| D-04 | shadow·off | 单窗退出，核对复原位置 | `{"op":"shadow","action":"off","app":"70031"}` | `ok, restored_to:[510,508,230,408], display:0, shadow:false`；winlist 复核 70031 回 `510,508,230×408`（与原位差值 0,0）；`status` 回 `shadow:false, display:0` | 119 | 无 | PASS |
| D-05 | shadow·off_all | 双窗搬进后一次性全部搬回 | 先 `on` 70031、再 `on` 70039，然后 `off_all` | 两次 on 回包 `display:73, restore_to:[510,508,230,408]`；winlist 两窗均 `-1420,40,230×408`；`off_all` 后两窗均回 `510,508,230×408`；`status` `shadow:false` | on 413 / 58；off_all 154 | 无 | PASS |

#### 3.1 四件套详情

**D-04 单窗复原**
- 请求：`{"id":13,"op":"shadow","action":"off","app":"70031"}`
- 返回：`{"ok":true,"data":{"restored_to":[510,508,230,408],"display":0,"shadow":false},"id":13}`
- 证据：winlist 测后 `pid=70031 bounds=510,508,230x408`；`status` 29ms 回 `{"shadow":false,"display":0}`。
- 结论：**PASS**。位置与尺寸按进屏前快照还原，无漂移。

**D-05 双窗 off_all**
- 请求：`{"id":17,"op":"shadow","action":"off_all"}`
- 返回：`{"ok":true,"data":{"display":0,"shadow":false},"id":17}`
- 证据：winlist 测后 70031/70039 均 `510,508,230x408`；`status` 27ms 归零；虚拟屏随最后一个窗口退出销毁（`system_profiler` 显示器数量回到 1）。
- 结论：**PASS**。多窗口场景 `off_all` 一次性全部复原，无孤儿窗口留在负坐标区。

### D4. 异常路径与 kill -9 恢复

这一节测：找不到应用、Electron 窗口、进程被 `kill -9` 后重启能否按状态文件把窗口搬回来。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| D-06a | 异常·找不到 | `on` 不存在的应用 | `{"op":"shadow","action":"on","app":"NoSuchAppXYZ"}` | `ok:false,"要指定 app，比如 shadow action=on app=TextEdit。"`（文案把「找不到」说成「没给 app」，见 F2） | 35 | 无 | PASS* |
| D-06b | 异常·Electron | `on` Electron 窗 Zaomeng 39825，记录实际是否搬动 | `{"op":"shadow","action":"on","app":"39825"}` | `ok, shadow:true, pid:39825, display:74, restore_to:[160,30,1600,900]`；winlist 复核窗口被搬进 `-1420,40,1400×820`（缩到虚拟屏可容尺寸）；`off_all` 后复原 `160,30,1600,900`；证据 `test-D-06-electron-on.png` | 443 | 无 | PASS* |
| D-06c | 崩溃·kill -9 | 进影子屏后强杀驱动，重启按状态文件复原 | `on 70031` → `kill -9` 驱动 pid → 重启实例 | 状态文件 `$TMPDIR/laji-cu-shadow.json`：`{"items":[{"y":508,"w":230,"h":408,"x":510,"pid":70031}]}`；强杀后窗口已被系统收回 `510,508`；新实例启动日志 `[shadow] 已把上一轮遗留的窗口搬回原位`；状态文件随后删除；`status` `shadow:false` | on 485 | 无 | PASS |

#### 4.1 四件套详情

**D-06b Electron 窗口实际行为（与旧边界备注不符，留档）**
- 请求：`{"id":21,"op":"shadow","action":"on","app":"39825"}`
- 返回：`{"ok":true,"data":{"bounds":[-1440,0,1440,900],"app":"Zaomeng AI","shadow":true,"display":74,"restore_to":[160,30,1600,900],"pid":39825}}`
- 证据：winlist 测前 `160,30,1600x900`，测后 `-1420,40,1400x820`；`off_all` 58ms 后回 `160,30,1600x900`，尺寸复原。
- 结论：**PASS***。旧备注「shadow 对 Electron 窗口无效（AX 设位置无效）」在本轮 Zaomeng AI 实例上**未复现**——窗口确实被搬入并可正常搬回。建议复核该边界备注是否仍适用；本用例未把该 Electron 留在影子屏。

**D-06c kill -9 状态兜底**
- 请求/步骤：`{"id":23,"op":"shadow","action":"on","app":"70031"}` → 读状态文件 → `kill -9 $(cat /tmp/cu-D.pid)` → 重启 D 实例。
- 证据：
  - 强杀前状态文件：`/var/folders/.../T/laji-cu-shadow.json`，记录 pid 70031 原位 `510,508,230,408`。
  - 强杀后：驱动已死，winlist 70031 已在 `510,508`（虚拟屏随进程退出被系统拆除，窗口被收回主屏）。
  - 重启后 `part-D-raw-err.log`：`2026-12-04 23:44:22.147 laji-cu[75106] [shadow] 已把上一轮遗留的窗口搬回原位`；状态文件已删除；`status` `shadow:false, display:0`，系统显示器数量 1。
- 结论：**PASS**。两层兜底都在：进程死亡时系统撤屏回收窗口；状态文件在新实例启动时二次复原并清理，未留下负坐标孤儿窗。

### D5. screenshot 正常 / 窗口优先级 / 越界 / 异常

这一节校验回包 `path` 存在、`bytes>0`、`window` 非 0，并用 `sips` 核对落盘尺寸；另测 `window=1`、`window=99` 与找不到/最小化应用的错误可读性。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| D-07a | 截图·原生 | TextEdit 单窗 | `{"op":"screenshot","app":"TextEdit"}` | `ok, window:39936, bytes:25090, path:.../shot-...-39936.png`；文件存在，`sips` 603×505 = 窗口 603×505；证据 `test-D-07-textedit.png` | 203 | 无 | PASS |
| D-07b | 截图·Chromium | Chrome pid 3466 主窗 | `{"op":"screenshot","app":"3466"}` | `ok, window:27486, bytes:504850`；`sips` 1920×965 = 窗口 1920×965；证据 `test-D-07-chrome.png` | 150 | 无 | PASS |
| D-08a | 窗口·序号 | `window=1`（单窗口应用，取第二顺位） | `{"op":"screenshot","app":"3466","window":1}` | `ok, window:0, bytes:742699`；回退全屏，`sips` 1920×1080；无越界告警 | 199 | 无 | PASS* |
| D-08b | 窗口·越界 | `window=99` | `{"op":"screenshot","app":"3466","window":99}` | `ok, window:0, bytes:742994`；回退全屏 1920×1080；无越界告警（见 F4） | 165 | 无 | PASS* |
| D-09a | 异常·找不到 | 不存在的应用 | `{"op":"screenshot","app":"NoSuchAppXYZ"}` | `ok:false,"没有找到 NoSuchAppXYZ。"`；报错可读 | 52 | 无 | PASS |
| D-09b | 异常·最小化 | 最小化后的计算器 70031 | `{"op":"screenshot","app":"70031"}` | `ok, window:0, bytes:689900`；回退全屏 1920×1080；无「窗口已最小化」提示 | 397 | 无 | PASS* |

#### 5.1 四件套详情

**D-07 尺寸校验**
- D-07a 返回：`{"data":{"window":39936,"app":"文本编辑","bytes":25090,"path":".../shot-1796399078-39936.png"}}`；`sips` `pixelWidth:603 pixelHeight:505`，与 `get_app` 窗口 `603×505` 一致。
- D-07b 返回：`{"data":{"path":".../shot-1796399083-27486.png","app":"Google Chrome","window":27486,"bytes":504850}}`；`sips` `1920×965`，与窗口 `1920×965` 一致。
- 口径说明：本轮 `screencapture` 落盘为 1× 点数（未按 2×  retina 翻倍），两张均与窗口点数一一对应；未观察到黑边/留黑。
- 结论：**PASS**。路径存在、字节数 >0、窗口号非 0、尺寸与目标窗口一致。

**D-08/D-09b 回退行为**
- 单窗口应用传 `window=1` 或越界 `window=99`、以及窗口最小化时，`CGWindowList` 筛不到 >200×200 的在屏窗，`windowNumber=0`，`screencapture` 退化为全屏截图；回包仍 `ok:true`，仅 `window:0` 标识，没有附带「未命中指定窗口」的说明（F4）。
- 结论：**PASS***——功能不报错、出图正常；但静默回退全屏容易把「截错窗」掩盖，建议回包标注 fallback 原因。

### D6. 预览小窗（附着 / 位置 / 自动消失 / 叠窗 / 340↔720 / 残留）

这一节用 `CGWindowList` 按驱动自身 pid 枚举浮层记录，读 `bounds / alpha / layer`，核对出现时机、位置、宽度档位与残留；AX 树先单独 dump 过，驱动进程自身是**空壳**（无任何按钮/标签可按编号点）。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| D-10a | 附着·出现 | screenshot 后浮层是否出现 | 连续 screenshot 70039 | 浮层 `layer=3`（floating），`alpha=1.0`，`340×220 @1564,785`；证据 `test-D-10-panel-340.png` | 随 screenshot | 无 | PASS |
| D-10b | 位置 | 贴哪一侧、内缩多少 | 同上 | 右下角：x=1564（右内缩 16pt），底边贴可见区下缘内缩；**不是右上角**。暂停态缩为 `196×139 @1708,869`（compact 196 档） | — | 无 | PASS |
| D-10c | 自动消失 | 空闲后是否自动收 | 末帧后轮询 alpha | 空闲后浮层 `alpha` 降到 ≈0.0002（记录残留、不可见）；暂停期间按设计保持不消失；6 秒干净时长本轮受并行打扰未复测 | — | 无 | PASS* |
| D-10d | 叠窗 | 连续 3 次 screenshot 是否叠多个浮层 | 连发 3 条 screenshot | 驱动 pid 名下始终仅 1 条浮层记录（同一 wid），无叠窗 | — | 无 | PASS |
| D-10e | 档位·340/720 | 点 `⤢` 在 340↔720 间切换并量宽度 | 坐标点标题栏放大按钮 | AX 空壳；合成事件多点位（1863,799 等）点击无响应，本轮无法从外部触发切档；实测常态 340 宽；720 档见既有证据 `preview-720.png`（720×631）与代码常量 | — | 无 | PASS* |
| D-10f | 残留 | 切换/退出后是否留窗 | 驱动 kill -9 后枚举 | 旧驱动浮层记录仍在 CGWindowList，`alpha≈0.0002`、不可见；新驱动浮层正常另建一条（F6 观察项） | — | 残留浮层记录 | PASS* |

#### 6.1 四件套详情

**D-10a/D-10b 附着与定位**
- 触发后枚举（pid 82043）：`wid=40575 layer=3 onscreen=true alpha=1.0 bounds=1564,785,340x220`。
- 位置核算：主屏宽 1920，右内缩 `1920-1564-340=16pt`；高度 220 = 340×画面比例 + 28pt 标题栏。暂停态实测 `196×139 @1708,869`，与代码 `compactWidth=196` 一致。
- 结论：**PASS**。附着随 screenshot/write 触发，右下角定位、层级 floating 符合设计。

**D-10d 三次连发不叠窗**
- 连发 3 条 `screenshot app=70039`，轮询仅 `wid=40575` 一条；未出现第二条浮层记录。

**D-10e 720 档未能外部复测（F5）**
- 代码口径（helper.swift）：常态 `width=340`，`⤢` 切到 `720` 再按回 340；既有证据 `docs/preview/preview-340.png`（340×313）、`preview-720.png`（720×631）。
- 本轮实测：驱动自身 AX 树为空（`axdump` 无任何子元素）；按面板 bounds 推算放大按钮中心 `x=1564+(340-50)+9≈1863`、`y≈799`，用与驱动同款 `CGEvent`（先 mouseMoved、down 15ms、up 25ms、盖 LAJI 章）多点位点击，浮层宽度始终 340 未变；未能在不重编译的前提下触发 `toggleBig()`。
- 结论：**PASS***。340 档实测通过；720 档本轮未真机复核，仅由代码常量与历史截图佐证。

**D-10f 退出后记录残留**
- 枚举全部 `owner=laji-cu` 窗口：存活驱动 `pid=82043 wid=40575 alpha=1.0 bounds=1564,785,340,220`；已死驱动 `pid=75106 wid=40381 alpha=0.0002277 bounds=1708,868,196,141`。旧记录不可见，但窗口枚举里未清理。

### D7. 失败项与边界问题

#### F1 `read`/`write` 忽略 `pid`，同名多实例解析到首个/前台实例（P2）
- 最小复现：
  ```bash
  /tmp/cu-targets/cu.sh /tmp/cu-in-D /tmp/cu-D-out.log '{"id":9,"op":"read","pid":70031}'
  # 回包 pid 却是 70039（另一同名计算器实例），快照挂到了错误进程
  /tmp/cu-targets/cu.sh /tmp/cu-in-D /tmp/cu-D-out.log '{"id":8,"op":"write","pid":70031,"action":"focus"}'
  # 回包 app=豆包 pid=32155；pid 未参与选择，focus 落到前台应用
  ```
- 期望：给 `pid` 时按 pid 定位进程；找不到应报错，不退化成前台/首个同名实例。
- 实际：`opRead` 只取 `appQuery`，不读 `pid`；`write` 的 `focus` 分支 `app` 为空时 `findApp(nil)` 退化为前台应用，`rawPid` 仅用于闸门判断。本轮因此误把 `cmd+m` 打到前台豆包窗口（已用 AX 复原，窗口未损坏）。与 B 组 F2/F3 同一根因，本组在 `read` 上再次复核到。
- 可能原因：解析层没有把 `rawPid` 兜底构造成 `NSRunningApplication(processIdentifier:)`，同名多实例没有按 pid 钉死。
- 影响面：降级可用——单实例/ bundle 应用正常；同名多实例或无 bundle 进程会读错树、点错窗且不报错。
- 修复优先级：**P2**。

#### F2 `shadow on` 找不到应用时报「要指定 app」，文案与实际不符（P2）
- 最小复现：`{"op":"shadow","action":"on","app":"NoSuchAppXYZ"}`
- 期望：回包「没有找到 NoSuchAppXYZ」，与 `screenshot`/`get_app` 口径一致。
- 实际：`findApp` 为 nil 后抛 `DriverError("要指定 app，比如 shadow action=on app=TextEdit。")`；参数其实给了、只是没匹配上。
- 可能原因：`opShadow` 复用了「缺 app 参数」的错误分支，未区分「未传」与「找不到」。
- 影响面：仅边界——不影响功能，排障文案误导。
- 修复优先级：**P2**。

#### F3 影子屏内 `via=cursor` 即使 `force:true` 也走不到 cursor 兜底（P2）
- 最小复现：
  ```bash
  # 70031 已在影子屏
  /tmp/cu-targets/cu.sh /tmp/cu-in-D /tmp/cu-D-out.log '{"op":"write","pid":70031,"action":"click_at","x":-1300,"y":200,"via":"cursor","force":true}'
  # 仍回「这个坐标上没能按下去…」，cursor 兜底未执行
  ```
- 期望：影子屏内 AX 未命中时，`force:true` 允许走 cursor 坐标点（光标进入虚拟屏，不影响用户主屏）。
- 实际：`backgroundOK` 对影子屏内目标为 true，AX 未命中后在 `if via=="ax" || backgroundOK` 分支直接抛错，`Shadow.shared.active` 的 cursor 闸门与后续 `clickAt` 都到不了；`force` 在这条路径上被忽略。
- 可能原因：放行豁免（影子屏内不拦人）和「不允许 cursor 兜底」两个判断叠在同一分支，force 口子只接进了暂停闸门，没接进影子屏分支。
- 影响面：降级可用——影子屏内工作应走 AX 元素点击；坐标兜底在影子屏内不可用，且报错文案没说明原因。
- 修复优先级：**P2**。

#### F4 `screenshot` 越界序号 / 最小化窗口静默回退全屏，无标注（P2）
- 最小复现：`{"op":"screenshot","app":"3466","window":99}`；或对最小化应用截图。
- 期望：回包标注「指定窗口未命中，已回退全屏」；越界序号可 clamp 到 0 或报错。
- 实际：`window:0` + 全屏 PNG，`ok:true`，bytes/路径正常，但调用方无法从回包区分「截到的就是目标窗」还是「全屏兜底」。
- 可能原因：`mine` 列表为空或序号越界时未设置任何提示字段。
- 影响面：仅边界——出图正常；模型可能误以为截到了指定小窗/气泡窗。
- 修复优先级：**P2**。

#### F5 预览小窗 `⤢` 放大入口本轮无法从外部触发，720 档未真机复测（P2）
- 最小复现：驱动自身 AX 树为空；按面板 bounds 推算按钮坐标 `(1863,799)`，`CGEvent` 合成点击（含 mouseMoved/down/up）多点位无响应，宽度始终 340。
- 期望：能通过元素编号或坐标点到 `⤢`，在 340↔720 间切换，回包/枚举能读到两档宽度。
- 实际：`⤢`/`×` 是自绘 `HitView`，未进 AX 树；本轮在不重编译前提下无法触发 `toggleBig()`。720 档宽度仅由代码常量 `720` 与历史截图 `preview-720.png`（720×631）佐证。
- 可能原因：自绘按钮未暴露 AX 可访问性元素；非激活面板对外部合成点击的命中链路本轮未打通（也可能是后台 nohup 实例的事件接收问题，需结合真机手点对照）。
- 影响面：降级可用——常态 340 档与暂停 196 档实测正常；放大档缺本轮真机证据。
- 修复优先级：**P2**。

#### F6 驱动退出后预览浮层窗口记录在 CGWindowList 残留（观察项，P2）
- 最小复现：`kill -9` D 驱动后枚举 `owner=laji-cu` 窗口，旧 wid 记录仍在，`alpha≈0.0002`、不可见。
- 期望：进程退出时浮层窗口随进程销毁，枚举不留下不可见记录。
- 实际：`stop()` 只 `orderOut`，窗口对象随进程回收，但窗口服务器记录在本轮枚举中仍可见（alpha≈0）；不影响新实例建浮层。
- 可能原因：`orderOut` 后未显式关闭/释放面板，记录回收依赖进程退出后的系统清理。
- 影响面：仅边界——用户不可见；多实例并行时枚举浮层可能把已死实例的记录误算进去。
- 修复优先级：**P2**（观察项，建议与 F5 一并复核）。

### D8. 口径与未覆盖项

- 计时：每条 op 取 `cu.sh` 单次墙钟 `elapsed_ms`，未按 spec 做同 op 5 次 p50。量级参考：`status/shadow status` 24–29ms；`shadow off/off_all` 119–154ms；首次 `shadow on` 413–795ms（含造屏）；`screenshot` 150–203ms（原生/Chromium 单窗）；cursor 点击 293ms。
- 已复原收尾：本组两条计算器窗均在主屏 `510,508`，`shadow status= false`，状态文件已删除，系统显示器数量 1；Zaomeng/Chrome/文本编辑窗口位置与内容未改动。
- 未在靶侧复核：影子屏内 AX 元素点击（快照被 F1 串到另一实例，未在错误进程上验证）；720 档实际宽度与帧内比例；「6 秒空闲自动收」的干净时长（暂停态按设计保持，并行打扰下未复现干净空闲窗）。
- 已知边界（非缺陷）：无 bundle 进程不进 `NSWorkspace`，`read/get_app/screenshot` 按名字找不到，只能 pid；无 bundle 靶本轮未承担 shadow 用例。
- 未执行：CDP 通道、write 输入原语矩阵、冷启动枚举、性能压测（其他组负责）。
- 附带观察：收工时对 nohup 后台实例发 `SIGTERM` 两次均未退出（`ps` 仍在），最终 `kill -9` 才停；影子状态此时已清空、窗口均在主屏。信号未退出的根因未在本轮定位（主 RunLoop 阻塞在 stdin 读取的可能性待查），建议与 F6 一并复核。


## 5. 稳定性与真实场景端到端

> 被测：`crates/laji-tools/bin/laji-cu` v0.1.0（未重新编译），macOS 27.2.1，主屏 1920×1080，虚拟屏 1440×900 @(-1440,0)。
> 本组独占 FIFO `/tmp/cu-in-E` 与日志 `/tmp/cu-E-*.log`；原始回包存档：`docs/preview/part-E-raw-out.log`（266 条）、`docs/preview/part-E-raw-err.log`（仅一行 `laji-cu 0.1.0 ready`）；靶日志：`docs/preview/part-E-target.log`；E2E 正文与落盘提取文本：`part-E-e2e-content.txt`、`part-E-rtf-extract.txt`；截图：`part-E-panel-content.png`（保存面板 + 三段正文）、`part-E-panel-blank-sheet.png`（空白跳转框）。
> 边界：只测连续/高频调用的稳定性与耗时分布、并发入队、长文本输入、一条 TextEdit 真实场景端到端；未碰 CDP、shadow 桌面包、预览小窗、异常输入容错（其他组负责）。未重新编译源码，未改用户已有文件；临时文件只写 `/tmp/cu-E-*`。机器上另有 A/B/C/D/seed 并行实例，均未按名字 pkill。
> 自有靶：无 bundle 进程 `target-generic`，pid **62935**，标题 `CU E`，落点 X=80/Y=120；按钮中心 `button_screen=[260,840]`，输入框中心 `field_screen=[290,746]`（左上角原点全局坐标）。

**一句话结论：后台 AX 连打 100 次零丢点、单次 p50 110ms（丝滑档），串行 FIFO 入队无串包，只读接口 5ms 级；但真实场景端到端没能按要求存到 `/tmp/cu-E-scene.txt`——保存面板的位置导航卡在 HID 键盘/和弦路径上（与 B 组 `type` 插不进字同一根因），正文虽经 RTF 落盘且逐字一致，指定路径与纯文本格式未达成；另发现 RSS 空闲仍涨、SIGTERM 退不干净、前台判定与 System Events 不一致三个待查项。**

> 环境归因说明（重要）：被测期间机器上有多组并行 GUI 回归，前台在 豆包/文本编辑/其他窗口 之间频繁切换。本组每条记录均以驱动 `status` 为准；凡光标/焦点位移无法与并行操作归因的，记「不可归因」。闸门基线：测前 `status.paused=true`（`human_idle_ms` 随并行操作波动，首测 513ms），`ax_trusted=true / screen_capture=true / input_tap=true`。并行实例的合成事件不带本进程的魔法章，会把本进程闸门反复触发暂停（见 F5）。

### E1. 基线与自检

这一节确认驱动可用、授权齐全、快照初始为空。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E-00 | 自检 | status 基线字段 | `{"op":"status"}` | ok，`version=0.1.0, ax_trusted=true, screen_capture=true, input_tap=true, paused=true, front={pid:32155,name:豆包}, snapshots=[]`；初始 RSS 12832 KB | 56 | 无 | PASS |

### E2. 连打 100 次：稳定性与耗时分布

这一节对后台靶按钮串行连发 100 次 `click_at via=ax`（不带 force、不带光标），统计成功/失败与单次耗时分布，并与靶日志 `buttonPressed` 条数逐条对账——丢点是最致命项。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E-01 | 连打·后台 AX | 串行 100 次点击靶按钮 (260,840) | `{"op":"write","pid":62935,"action":"click_at","x":260,"y":840,"via":"ax"}` ×100 | 100/100 `ok, via:"ax", at:[260,840]`；靶日志 `buttonPressed` **101 条** = 1 次探路 + 100 次连打，**丢点 0**；`mouseDown` 0 条（AXPress 语义按下不产生鼠标事件，预期） | 见分布 | 无（光标未动、未抢焦点） | PASS |

#### 2.1 耗时分布（100 次实测墙钟，ms）

| 样本数 | min | p50 | p95 | max | mean | 总耗时 |
| --- | --- | --- | --- | --- | --- | --- |
| 100 | 106 | 110 | 115 | 118 | 111 | 11071 |

- 全部落在 **丝滑档（<150ms）**；p95 与 max 仅差 3ms，长尾极短，连打过程中没有越飙越慢的趋势。
- 对账：`grep -c buttonPressed part-E-target.log` = 101，与「1 探路 + 100 连打」严格相等；无重点点、无丢失点。

#### 2.2 四件套详情（首条 + 对账证据）

- 请求：`{"id":4,"op":"write","pid":62935,"action":"click_at","x":260,"y":840,"via":"ax"}`
- 返回：`{"id":4,"ok":true,"data":{"via":"ax","action":"click_at","at":[260,840]}}`
- 证据：`part-E-target.log`
  ```
  1796398639.955 ready frame=80,120,420,452 btn=260,840
  1796398695.844 buttonPressed value=
  ...（连打段共 100 条 buttonPressed）
  1796398732.903 buttonPressed value=
  ```
- 结论：**PASS**。后台 AX 路径在 `paused=true` 下走 `backgroundOK` 放行，100 次全部命中靶按钮，无丢点、无重影、无光标位移。

### E3. 连打后健康度

连打结束立刻 `status` 与 `read`（真实 bundle 应用 豆包）各一次，确认驱动没卡、快照表没有无限增长。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E-02a | 健康·status | 连打后查快照表 | `{"op":"status"}` | ok；`snapshots=["s1"]`，未随连打增长；`paused=true, input_tap=true` | 10 | 无 | PASS |
| E-02b | 健康·get_app | 枚举真实应用窗口 | `{"op":"get_app","app":"豆包"}` | ok，返回 1 窗口、`frontmost=true` | 4 | 无 | PASS |
| E-02c | 健康·read | 读真实应用控件树 | `{"op":"read","app":"豆包"}` | ok，`rows=5, nodes=12, snapshot=s1`；驱动响应正常 | 9 | 无 | PASS |

- 结论：**PASS**。连打后驱动即时响应；快照数组保持 1 份（旧快照按应用淘汰，未无限堆积）。

### E4. 高频只读 50 次

`list_apps` / `get_app` 交替 50 次，统计耗时与错误率，并对比进程 RSS 前后变化，观察句柄/内存泄漏征兆。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E-03 | 高频只读 | list_apps / get_app(豆包) 交替 ×50 | `{"op":"list_apps"}` / `{"op":"get_app","app":"豆包"}` | 50/50 `ok`，0 错误；RSS 15024 → 15808 KB（+784 KB） | 见分布 | 无 | PASS* |

#### 4.1 耗时分布（50 次实测墙钟，ms）

| 样本数 | min | p50 | p95 | max | mean |
| --- | --- | --- | --- | --- | --- |
| 50 | 4 | 5 | 5 | 10 | 5 |

- 只读接口 5ms 级，错误率 0。RSS 增量 +784 KB / 50 次，量级不大；FD 数收尾时 28（基线 11）。长时间趋势见 §9 与 F2。
- 结论：**PASS***。单次丝滑、无报错；内存是否随只读次数单调上涨需更长压测确认（当前样本不足以判定泄漏）。

### E5. 并发入队

同一时刻往 FIFO 灌多条不同 id 请求，核对回包是否齐全、id 是否串、是否按入队顺序串行排队。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E-04 | 并发·5 条 | 同时灌入 status / list_apps / get_app / read / list_apps（id 201–205） | 5 条 write 前不等待，统一收包 | 5/5 回包齐全；到达顺序 **201→202→203→204→205**；id 一一对应无串包；各条 15/15/15/15/20ms | 15–20 | 无 | PASS |
| E-05 | 并发·慢+快 | 先灌 read（慢）后灌 status（快），观察排队 | id 301 `read`、id 302 `status` | 到达顺序 **301→302**；301 20ms、302 25ms；无队头反转、无 id 错位 | 20 / 25 | 无 | PASS |

#### 5.1 四件套详情

- 协议层：`inputLoop` 单线程 `readLine → handle → emit` 严格串行；FIFO 内请求按入队顺序逐条处理，回包顺序与入队一致。
- 证据：E-04 五条回包 `id` 分别为 201/202/203/204/205，`ok:true`；E-05 慢请求 301 先回、快请求 302 后回，未出现快请求插队串包。
- 结论：**PASS**。并发入队行为为 FIFO 串行：不会并行抢资源，也不会串 id；代价是慢请求会挡住后续请求（队头阻塞），符合单线程模型预期。

### E6. 长文本输入（2000 字中文）

两条路径各一次：`set_value`（AX 直写）与 `type`（HID 字符注入），校验回包字数、耗时与回读长度。对象为真实 bundle 应用 TextEdit 的 TextArea（无 bundle 靶不进 NSWorkspace，走不了元素定位，见 F7）。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E-06 | 长文本·set_value | 2000 字中文写 TextArea | `{"op":"write","app":"TextEdit","window":0,"index":1,"action":"set_value","text":<2000 字>}` | `ok, target:"s6:1"`；短标记回读一致；2000 字时 AX getter 回读截断到 **81 字**并带省略号「…」，真实文档长度未能经 AX 复核 | 10–14 | 无 | PASS* |
| E-07 | 长文本·type | 同 2000 字走 `type` 路径 | `{"op":"write","app":"TextEdit","window":0,"index":1,"action":"type","text":<2000 字>}` | 回包 `typed:2000, value_after:""`；复测 TextArea 回读为空，**字未落地** | 2067 | 焦点不可归因 | FAIL |

#### 6.1 四件套详情

- E-06 set_value：请求 `index:1` 直写 AX 值；短串「标记ABC123测试」回读逐字一致，证明 AX 设值/回读链路本身正常。2000 字长串时，`read` 暴露的 TextArea `value` 仅 81 字 + 尾部省略号，系 AX 值 getter 的长度截断（见 F6）；尝试 `cmd+a`/`cmd+c` 走剪贴板核对真实长度，剪贴板为空（复制和弦未落地，同 E-07/HID 路径问题），故长串真实字数未能在本组闭环复核。
- E-07 type：请求 `index:1` 解析元素 → 设焦点 → `typeText` 逐段投 Unicode 事件；回包虚报 `typed:2000`，但 `value_after=""`、复测树 TextArea 无 value。与 B 组 B-16/B-17（ASCII/中文/emoji 均插不进字）互证：`typeText` 的无真实键码 Unicode 合成键事件不被 AppKit 编辑框接受。
- 结论：set_value **PASS***（直写可用，长串回读口径受限）；type **FAIL**（未落地且虚报字数，根因见 B-F1，本组在 2000 字规模复现）。

### E7. 真实场景端到端（TextEdit 新建 → 写入 → 全选 → 保存 → 校验）

重点用例：全程驱动自动完成，不允许人手动介入。目标流程：`open` 新文稿 → 写入 3 段中文（含标点与换行）→ `cmd+a` → `cmd+s` 存到 `/tmp/cu-E-scene.txt` → `cat` 逐字校验。

正文（130 字，3 段，存档 `part-E-e2e-content.txt`）：

```
第一段：laji-cu 端到端稳定性回归测试，这是第一行正文，包含标点、逗号、句号与分号；
第二段：第二次写入的内容，验证换行与段落分隔是否被准确保留，数字 12345 混入其中。
第三段：收尾段落，保存后逐字比对，确认落盘文件与输入完全一致，没有丢字或串段。
```

| # | 维度 | 步骤 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E-08a | E2E·新建 | `cmd+n` 开空文稿 | `{"op":"write","app":"TextEdit","action":"key","key":"cmd+n"}` | ok，get_app 出现新文稿「未命名8」(window 0) | — | 无 | PASS |
| E-08b | E2E·写入 | set_value 写入三段正文 | `{"op":"write","app":"TextEdit","window":0,"index":1,"action":"set_value","text":<130 字>}` | ok，`target:"s18:1"`；AX 回读保留段落换行 `⏎`；截图 `part-E-panel-content.png` 三段齐全 | 9 | 无 | PASS |
| E-08c | E2E·全选 | `cmd+a`（首次被闸门拦，resume 后重试） | `{"op":"write","app":"TextEdit","action":"key","key":"cmd+a"}` | 首次 id133 `user_took_over`；resume 后重试 id140 `ok, key:"cmd+a"` | 823 | 闸门暂停 | PASS* |
| E-08d | E2E·保存呼出 | `cmd+s`（首次被闸门拦，重试） | `{"op":"write","app":"TextEdit","action":"key","key":"cmd+s"}` | 首次 id134 `user_took_over`；重试 id141 `ok, key:"cmd+s"`；保存面板弹出（截图 `part-E-panel-content.png`） | 834 | 闸门暂停 | PASS* |
| E-08e | E2E·文件名 | AX 直写文件名为 `cu-E-scene.txt` | `{"op":"write","app":"TextEdit","window":0,"index":50,"action":"set_value","text":"cu-E-scene.txt"}` | ok，`target:"s26:50"`；面板文件名回读 `cu-E-scene.txt` | — | 无 | PASS |
| E-08f | E2E·位置导航 | `shift+cmd+g` 跳目录，路径框写 `/tmp` | 和弦 `shift+cmd+g`；`index:58 set_value "/tmp"` | 和弦回包 ok，但文件名被泄漏字符污染成 `cu-E-scene.txttai ha`；跳转框空白（`part-E-panel-blank-sheet.png`）；`/tmp` 写入路径框成功；`Return` 被闸门拦（id175 `user_took_over`），**跳转未确认** | — | 焦点不可归因 | FAIL |
| E-08g | E2E·校验 | 检查 `/tmp/cu-E-scene.txt` | `cat /tmp/cu-E-scene.txt` | **文件未生成**；文档最终存为默认 iCloud 位置 `未命名8.rtf`；`textutil` 提取文本与预期 **130 字逐字一致**（`part-E-rtf-extract.txt`，diff 无差异） | — | 无 | FAIL |

#### 7.1 结论与卡点定位

- **已走通**：新建文稿 → set_value 写入三段正文（换行/标点保留，截图可见）→ 全选 → 呼出保存面板 → AX 改文件名。正文内容最终经 RTF 落盘，提取纯文本与预期逐字一致（130/130 字，diff 为空）。
- **未走通**：保存面板的**位置导航**没能落到 `/tmp`。该步骤依赖 HID 键盘/和弦（`shift+cmd+g` 跳目录、路径框回车确认），而本会话 HID 字符/和弦路径不可靠：和弦泄漏字符进文件名、跳转框空白、Return 被闸门拦截后未再确认。最终 `/tmp/cu-E-scene.txt` 未生成；文件落在 iCloud 默认目录、格式为 RTF、文件名仍为 `未命名8.rtf`，均不符合指定交付口径。
- **人工介入**：全程无人手动点击/手动保存；卡点是驱动自动流程在保存面板导航处失败，非人工兜底。
- 遗留测试产物：`~/Library/Mobile Documents/com~apple~TextEdit/Documents/未命名8.rtf`（本组 E2E 生成，未擅自删除）。

### E8. 前台闸门对照

把目标切到前台视角，连发 10 次不带 force 的写入，预期被闸门拦截；验证这是「保护」而不是「卡死」。

| # | 维度 | 用例 | 请求 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E-09 | 闸门·前台拦截 | paused 下对驱动自认前台应用连发 10 次 `focus`（不带 force） | `{"op":"write","app":"豆包","action":"focus"}` ×10 | **10/10 拦截**，全部 `ok:false, error:"user_took_over：你正在操作这台电脑，laji-cu 已暂停，这一次没有点。等你点了浮层上的「继续」再发一次；确实要我盖上去就传 force=true。"`；5ms 内快速拒绝，未合成事件；`resume` 后即放行 | 5（min/p50/max 均 5） | 无 | PASS |

#### 8.1 说明与保留

- 拦截是**保护**：5ms 返回明确文案，不挂起、不卡死；`op:resume` 清暂停后后续写入正常放行（E-08c/E-08d 重试即成功）。
- 保留：本组自有靶是无 bundle 进程，未能通过驱动/JXA 激活到前台（JXA `activate` 方法在该 macOS 版本不可用）；对照改在驱动 `status.front` 自认的前台应用「豆包」上做。另测到驱动前台判定与 System Events 不一致（见 F4），前台视角的闸门边界建议在判定口径修正后复测。

### E9. 长时稳定：RSS 曲线

连打期间每分钟采一次 RSS（3 点），并补只读后、杀进程前的采样；快照数组长度一并记录。

| 采样点 | RSS (KB) | 说明 |
| --- | --- | --- |
| 初始（E-00） | 12832 | 实例刚起 |
| 连打前 | 14176 | 100 次连打起点 |
| 连打中段 | 14640 | 第 50 次前后 |
| 连打结束 | 14992 | 100 次完成 |
| 只读 50 次后 | 15808 | E-03 结束 |
| 多次 read/面板树后 | ≈150128 | E2E 读树与保存面板操作后 |
| 空闲采样 1 | 158128 | 无新请求 |
| 空闲采样 2 | 160032 | 2s 后 |
| 空闲采样 3 | 161968 | 再 2s 后 |
| 空闲 10s 后 | 179856 | 无新请求 |
| 杀进程前 | 196528 | SIGTERM 时 |

- 快照数组有界：收尾 `snapshots=[s28,s29,s30,s31]`（4 份，按应用淘汰），未见无限增长。
- 但 RSS 在多次 `read`/面板树展开后跳到 150MB 量级，且**无新请求的空闲期仍在上涨**（约 2MB/2s）。对比其他在跑实例：103MB/24min、14MB/19min，个体差异大。当前样本不足以定性为泄漏，记待查（F2）。

### E10. 收尾与重启验回

杀掉自有实例后，确认无残留浮层/菜单栏图标/fifo 读线程；再起一个新实例看能否秒回 status。

| # | 维度 | 用例 | 请求/操作 | 返回/证据 | 耗时ms | 干扰 | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| E-11a | 收尾·退出 | SIGTERM 杀自有实例 | `kill $(cat /tmp/cu-E.pid)` | SIGTERM 后 4.5s 进程仍存活（RSS 204256 KB），最终需 SIGKILL 才退出（见 F3）；退出后 fifo 无占用、无子进程 | — | 无 | FAIL |
| E-11b | 收尾·残留 | 查浮层/图标/读线程 | `lsof /tmp/cu-in-E`、`pgrep -P <pid>` | fifo 无进程占用、无子进程；`LAJI_CU_UI=0` 未装指示条/菜单栏图标；无残留 | — | 无 | PASS |
| E-11c | 重启·秒回 | 新实例起 status | 新 FIFO `/tmp/cu-in-E2`，`{"id":1,"op":"status"}` | ok，`snapshots=[], paused=false, ax_trusted=true`；`elapsed_ms=59`（含脚本墙钟 134ms） | 59 | 无 | PASS |

- 结论：除退出信号不优雅（F3）外，收尾无残留；冷启动新实例 status 秒回，快照清空、闸门复位。

### E11. 失败项与边界问题

#### F1 E2E 保存到 `/tmp` 未完成：保存面板位置导航卡在 HID 键盘/和弦路径（P1）

- 最小复现：
  ```bash
  # 1) open TextEdit 新文稿；2) set_value 写入正文；3) cmd+s 呼出面板
  /tmp/cu-targets/cu.sh /tmp/cu-in-E /tmp/cu-E-out.log '{"id":141,"op":"write","app":"TextEdit","action":"key","key":"cmd+s"}'
  # 4) shift+cmd+g 跳目录 → 路径框写 /tmp → Return；依赖 HID 和弦与字符事件
  ```
- 期望：保存面板导航到 `/tmp`，文件名 `cu-E-scene.txt`，纯文本落盘，`cat` 与正文逐字一致。
- 实际：文件名可经 AX 直写成功；但 `shift+cmd+g` 后跳转框空白、文件名被泄漏字符污染（`cu-E-scene.txttai ha`），`Return` 被闸门拦截后跳转未确认；`/tmp/cu-E-scene.txt` 未生成。正文最终存为默认 iCloud 位置 `未命名8.rtf`，提取文本虽与预期 130 字逐字一致，但路径、格式、文件名三项口径均未达成。
- 可能原因：位置导航复用 `typeText`/`pressChord` 的 HID 注入路径；该路径在本会话不可靠（和弦泄漏字符；`typeText` 不看目标、只往前台投，根因见第 7.1 节与总表 F1）。保存面板内又没有可用的 AX 直达「前往文件夹/路径」元素替代键盘路径。
- 影响面：阻断主流程——任何需要在系统保存/打开对话框里输路径、跳转目录的自动化都走不通；文档内容本身能写进去，但落盘位置与格式不可控。
- 修复优先级：**P1**。

#### F2 RSS 多次读树后持续上涨，空闲未回落，疑似 AX 元素/快照缓存泄漏（P2，待查）

- 最小复现：连续多次 `read`（展开 TextEdit/保存面板控件树）后，`ps -o rss=` 观察空闲期 RSS。
- 期望：读树结束后内存趋于平稳，空闲期不持续增长。
- 实际：连打/只读阶段 12.8→15.8MB 平缓；多次 read 与面板树后跳到 ≈150MB，无新请求的空闲采样仍以约 2MB/2s 上涨，杀前 196MB。快照数组有界（4 份），但 AX 元素句柄/缓存是否随快照淘汰一并释放，本组未在代码层核实。
- 可能原因：`read` 构建的 AX 元素引用、字符串缓存未随旧快照释放；或并行内存压力下 RSS 统计波动。需更长时长压测 + 内存剖面定性。
- 影响面：降级可用——短任务无感；长时间挂着跑可能吃内存。
- 修复优先级：**P2**。

#### F3 SIGTERM 不优雅退出，必须 SIGKILL（P2）

- 最小复现：`LAJI_CU_UI=0 nohup ./bin/laji-cu < fifo ... &` 后 `kill <pid>`，观察是否退出。
- 期望：SIGTERM/SIGINT/SIGHUP 触发 `installShadowCleanup` 的 DispatchSource 优雅退出，撤屏清状态。
- 实际：SIGTERM 后 4.5s 进程仍存活，只能 SIGKILL 收尾。
- 可能原因：`LAJI_CU_UI=0` 模式下 `inputLoop` 在主线程同步 `readLine` 阻塞；信号源派发在 `.main` 队列，主线程被 stdin 读占住，信号回调排不上来（对照 helper.swift `installShadowCleanup` 与 `inputLoop`）。
- 影响面：降级可用——收尾不干净，极端情况下进程赖着占 fifo/内存；影子屏清理依赖 atexit/状态文件兜底。
- 修复优先级：**P2**（信号源改独立队列，或 stdin 读用非阻塞/可中断唤醒）。

#### F4 前台判定 `NSWorkspace.frontmostApplication` 与 System Events 不一致（P2）

- 最小复现：`activate` 某应用后，分别用驱动 `status.front` 与 `System Events … first process whose frontmost is true` 读取前台。
- 期望：两者报同一前台应用。
- 实际：AppleScript 激活 TextEdit 后延迟 0.5s，System Events 报 `TextEdit`，驱动 `status.front` 仍报 `豆包(32155)`。
- 可能原因：`NSWorkspace.frontmostApplication` 缓存/取值口径与 System Events 的 frontmost 口径在多窗口/并行激活场景下不同步；驱动闸门 `backgroundOK` 与 `focusApp` 等待都依赖这个值，判定偏差会让后台/前台豁免误判。
- 影响面：降级可用——闸门放行/拦截与焦点等待可能基于过期前台值。
- 修复优先级：**P2**。

#### F5 跨进程合成事件未互认魔法章，并行实例把本进程闸门反复触发暂停（P2）

- 最小复现：机器上多组 driver 实例并行跑，观察本进程 `status.paused` 反复变 `true`。
- 期望：自己人（含同机其他实例）的合成事件不判成人接管。
- 实际：本组测试期间闸门被反复触发暂停（E-08c/E-08d/E-08f 均遇 `user_took_over`），`human_idle_ms` 回落；他实例事件不带本进程 `LAJI_MAGIC` 章，本进程 InputTap 视为真人触摸。
- 可能原因：魔法章按进程内事件源识别，跨进程的合成 HID 事件在 tap 回调里认不出；并行回归时互相触发暂停。
- 影响面：仅边界——单用户单实例场景不明显；多 agent 并行或同机多驱动时闸门过敏。
- 修复优先级：**P2**。

#### F6 `set_value` 长串 AX 回读被截断到约 81 字并带省略号，长文长度无法经 getter 闭环复核（P2）

- 最小复现：对 TextArea `set_value` 写入 2000 字，再 `read` 看 TextArea `value`。
- 期望：回读值为完整写入内容，长度与写入一致。
- 实际：回读仅 81 字 + 尾部「…」；短串（9 字）回读完整一致。
- 可能原因：AX `value` 属性 getter 对长文本做了展示长度截断；设值本身可能完整，需剪贴板/落盘才能核真实长度，而本组复制和弦未落地，未能闭环。
- 影响面：仅边界——长文校验不能只信 AX 回读；建议回读走剪贴板或落盘对账。
- 修复优先级：**P2**。

#### F7 边界限制（非新缺陷）：无 bundle 进程不可 read/set_value/元素定位，type 无 pid 直投

- 现象：shell 直起的 `target-generic` 不进 `NSWorkspace`，`list_apps/get_app/read` 看不到；`set_value`/`index`/`name` 解析依赖快照，对该靶不可用；非影子模式 `type` 不按 pid 路由（`typeIntoPid` 仅 shadow 分支调用）。
- 处置：元素级/长文本用例改在真实 bundle 应用 TextEdit 上完成；该限制与基线 F1、B-F2、B-F4 同源，本组不重复立项。

### E12. 口径与未覆盖项

- 计时：连打/只读/并发为脚本直读 FIFO 的墙钟毫秒，分布给 min/p50/p95/max/mean；`key`/`focus` 类含 `activate` 后等待，单次 711–834ms（卡顿档）。判定口径见主报告「丝滑/可用/卡顿/不可用」四档。
- 未在靶侧复核：type/scroll/后台 HID 事件的落点（投向当前前台窗口，后台靶日志无 `textChanged/keyDown/scroll` 行）；长串 set_value 的真实字数（AX getter 截断 + 复制和弦未落地）。相关用例记 PASS* 或 FAIL，未推测为通过。
- 未执行：CDP 通道、shadow 桌面包豁免与屏内操作、预览小窗附着/detach、异常输入容错、冷启动枚举（其他组负责）。
- 环境干扰：多组并行实例同机回归，前台/焦点在应用间切换；标注「不可归因」的位移不硬判 bug。E2E 遗留产物 `未命名8.rtf` 在 iCloud TextEdit 目录，未擅自清理。


## 6. 失败项总表（按优先级）

同根因的条目已合并，避免"一个毛病报五次"。明细见各组分节。

| 编号 | 问题 | 级别 | 影响面 | 来源组 | 修复方向 |
| --- | --- | --- | --- | --- | --- |
| F1 | **指定 pid / 非前台目标的 type、key、focus、via=cursor 点击不按目标路由**：字落到当前前台应用或丢失，光标点落到遮挡窗口，回包仍 `ok:true` | **P1（安全风险，建议按 P0 排期）** | 阻断"对指定窗口操作"这条主用法；最坏情况是往用户正在用的窗口里打字/点击 | B-F1/F2/F3/F4、D-F1、E-F7、基线 F1、主测复验 | 见 7.2 |
| F2 | headless（`LAJI_CU_UI=0`）下 SIGTERM/SIGINT 不退出，只能 `kill -9` | P1 | 宿主每次退出泄漏一个进程，占 fifo 与内存 | A-F1、E-F3、D 观察 | 见 7.2 |
| F3 | CDP `eval` 返回对象/数组不是 JSON，`true→1`、`null→"<null>"` | P1 | 上层无法稳定解析结构化返回值 | C-F1 | `result.value` 走 JSONSerialization 回写 |
| F4 | CDP `key` 只派发合成 KeyboardEvent，`return` 不提交、`cmd+a` 不全选 | P1 | 依赖默认行为的表单/快捷键不可靠 | C-F2 | 改 `Input.dispatchKeyEvent` |
| F5 | 真实场景"存到指定路径"未达成：保存面板位置导航走不通 | P1 | 需要落盘到指定目录的流程全部受阻 | E-F1 | 随 F1 修好大半；面板导航优先走 AX 直写路径框 |
| F6 | `read` / `screenshot` 不支持 pid 定位；同名多实例会解析到别的实例 | P2 | 多实例或无 bundle 场景读错树、截错窗 | D-F1、基线 F1 | 与 F1 同一次改动里统一 `rawPid` 兜底 |
| F7 | `read` 越界 `window` 静默钳位到 0 | P2 | 多窗口应用传错窗口号时静默读主窗 | A-F2 | 越界返回错误或回显 `window_clamped` |
| F8 | `truncated` 与正文截断标记两层口径不一致 | P2 | 上层误判"文本太长" | A-F3 | 拆 `truncated_nodes` / `truncated_budget` |
| F9 | 部分 WebContent 条目缺 `path` 字段 | P2 | 上层不判空会踩 nil | A-F4 | 回退可执行路径或固定空串 |
| F10 | 参数类型错配 / 空串被静默兜底，不报参数错误 | P2 | 传参笔误不暴露，事后难追溯 | A-F5 | 加参数校验层 |
| F11 | `get_app` 的 windows 混入非 AXWindow（Finder 出现 AXScrollArea） | P2 | 按窗口列表定位/截图可能取到异常条目 | A-F6 | 按 role 过滤 |
| F12 | `shadow on` 找不到应用时报"要指定 app" | P2 | 文案误导，不影响功能 | D-F2 | 区分"未传"与"没找到" |
| F13 | 影子屏内 `force:true` 也走不到 cursor 兜底 | P2 | 影子屏内坐标兜底不可用 | D-F3 | 把 force 口子接进影子屏分支 |
| F14 | `screenshot` 越界序号/最小化静默回退全屏，无标注 | P2 | 上层以为截到了指定小窗 | D-F4 | 回包加 `fallback_fullscreen:true` |
| F15 | CDP `enable` 重启后不恢复页面/启动参数/user-data-dir | P2 | 上下文丢失，但已在预期内 | C-F3 | 回包/提示里写明"会话不延续" |
| F16 | 多次 `read` 后 RSS 涨到 150MB+，空闲仍以约 2MB/2s 上涨 | P2（待查） | 长时挂机会吃内存 | E-F2 | 需内存剖面定性 |
| F17 | 前台判定 `NSWorkspace.frontmostApplication` 与 System Events 不一致 | P2 | 闸门放行/焦点等待基于过期值 | E-F4 | 用 `kCGWindowLayer`/AX 交叉校正 |
| F18 | 多实例并行时互相触发暂停（跨进程合成事件不认魔法章） | P2 | 同机多驱动/多 agent 时闸门过敏 | E-F5、主测观察 | 事件源识别加全局标识 |
| F19 | 预览小窗 `⤢` 无法从外部触发，720 档缺本轮真机证据 | P2 | 放大档未回归 | D-F5 | 自绘按钮补 AX 元素 |
| F20 | 驱动退出后预览浮层在 CGWindowList 留不可见记录 | P2（观察） | 用户不可见 | D-F6 | `orderOut` 后显式 close |

## 7. 交叉验证与裁决

五个组独立跑，结论有冲突的地方由主测人在"只剩用户自己的实例"的干净环境下复验过。这一节是裁决结果。

### 7.1 关键纠正：`type` 没有坏，坏的是"路由"

B 组把 `type` 判为"Unicode 合成键插不进字（AppKit 不接受）"，主测复验后**这个归因不成立**：

| 复验 | 命令要点 | 结果 |
| --- | --- | --- |
| 带 index、目标为前台 TextEdit | `{"op":"write","app":"com.apple.TextEdit","action":"type","index":1,"text":"驱动T1","force":true}` | `value_after="不吃蛋糕和SE驱动T1"`，**中文正常落字** |
| 不带 index、目标为前台 TextEdit | `{"op":"write","app":"com.apple.TextEdit","action":"type","text":"前台T2","force":true}` | 回读 `…驱动T1前台T2`，**正常落字** |
| 和弦 + 默认动作 | `key:"cmd+a"` 后 `key:"x"` | 文稿整体变为 `x`，**全选与替换都生效** |
| 只给 pid、目标是后台无 bundle 进程 | `{"op":"write","pid":<靶>,"action":"type","text":"泄漏X1","force":true}` | 靶日志无 `keyDown`，前台文稿也未被写入 → **事件丢失** |
| 只给 pid 的坐标点击（cursor 路径） | `{"op":"write","pid":<靶>,"action":"click_at","x":260,"y":440,"via":"cursor","force":true}` | 回包 `ok`，光标确从 787 移到 260，但靶日志**无 mouseDown** → 点到了遮挡窗口 |

结论：`typeText` 固定往 `.cghidEventTap` 投递，完全不看 `app`/`pid`；而 `bringFront()` 内部 `if let a = app`，对无 bundle 的 pid 目标 `app` 为 nil，抬窗被跳过。于是"指定了 A，实际打到前台 B（或丢失）"，并且 `typed` 只是把请求里的字数回填，没有任何校验。B 组看到的"插不进字"，是被打到了另一个窗口/另一个文稿。

**这条同时解释了 B-F2（focus 忽略 pid）、B-F3（cursor 不抬窗）、D-F1（同名实例读错）、基线 F1（pid 查不到）——同一个根因，合并为 F1。**

### 7.2 修复顺序建议（按性价比）

1. **统一 pid 解析（修 F1 + F6）**：在 `opWrite`/`opRead` 入口把 `rawPid` 兜底成 `NSRunningApplication(processIdentifier:)`，`findApp` 增加"pid 直通 + 不要求 bundleIdentifier"的分支；`type`/`key`/`focus`/`scroll` 全部改为 pid 优先，目标不是前台时用已有的 `typeIntoPid`（`postToPid`）而不是 HID `typeText`，两者都不可用时**报错**，绝不静默改目标。顺带把 `typed` 改成写入后回读校验的结果。
2. **SIGTERM 能退（F2）**：`installShadowCleanup` 的信号源别挂在 `.main` 队列——headless 时主线程阻塞在 `readLine()`，main 队列根本不泵；改挂到独立队列，清理里需要主线程的部分再 `async` 回主。
3. **CDP 两个失真（F3/F4）**：`eval` 的返回值统一走 `JSONSerialization`；`key` 走 `Input.dispatchKeyEvent`（text + key + code + modifiers），别再 `dispatchEvent`。
4. **保存对话框（F5）**：F1 修好后 `shift+cmd+g` + 路径框基本能用；更稳的是直接 AX 写路径框（本轮已验证"AX 直写 /tmp 成功"），少一层键盘依赖。
5. **一批 P2**：`window` 越界报错、`truncated` 拆两个字段、`screenshot` 回退加标注、`shadow` 文案、`get_app` 过滤非 AXWindow。

### 7.3 需要复核的两处

- **Electron 窗口能否进影子屏**：旧结论是"搬不动"，D 组本轮在 Zaomeng AI 实例上**搬进去了也搬回来了**（有截图 `test-D-06-electron-on.png`）。可能是版本或窗口样式变化，建议单独复核后再决定文档怎么改。
- **RSS 上涨**：E 组看到 12.8MB → 196MB 的过程，但同机其他实例是 103MB/24min、14MB/19min，个体差异大，且当时有并行实例抢内存。定性需要单实例长时压测 + 内存剖面，本轮不下"泄漏"结论。

### 7.4 本次测试的干扰因素（影响读数，但不影响定性）

- **用户当时正在使用这台电脑**：`paused` 长时间为 true，前台在豆包/Chrome/TextEdit 之间跳；部分"光标位移"无法归因到驱动（已标"不可归因"，未硬判 bug）。
- **5 个驱动实例同机并行**：跨进程合成事件不认魔法章，互相把对方的闸门触发成暂停（F18），个别用例（B 的 cursor/scroll 落点、E 的按键流）因此只能记 PASS*。
- 这两点在生产是单实例 + 用户空闲场景，影响会小很多；但 F18 在多 agent 并发时是真问题，值得单独看。

## 8. 整体判断

| 维度 | 判断 |
| --- | --- |
| 能起、能连、能枚举 | 合格，冷启动 110–118ms，异常输入不崩 |
| 后台读界面（AX） | 合格，树可读、节点结构清晰，5ms 级 |
| 后台点击（AX 元素/坐标） | **优秀**，100/100 命中、p50 110ms、不挪光标不抢焦点 |
| 前台受控点击（cursor） | 有条件可用，抢光标是设计代价；指定 pid 时不抬窗是缺陷（F1） |
| 打字/按键 | 前台目标可用；**指定目标不可用**（F1），这是当前最大短板 |
| CDP | 主链路可用（230–345ms），`eval` 结构化与 `key` 默认动作需修 |
| 影子屏 | 进/出/异常恢复都通过，P2 文案与小缺口若干 |
| 截图与预览 | 出图正常，越界兜底缺标注，720 档未回归 |
| 稳定性 | 连打/并发/长文本无丢点无串包；退出信号与 RSS 待修 |

一句话：**"后台点得又快又准"这条已经站得住，可以放心用；"照我说的那个窗口去打字"这条还不站得住，会在用户正在用的窗口里落字，必须修完再对外。**

---

# 第二轮（R2）：分层重构 + 缺陷修复回归

> 被测：同一 `laji-cu` Swift 驱动，第二轮按 `docs/cu-round2-plan.md` 分层（driver core / task core / monitor / policy / platform）并修复第一轮 F1–F4。
> 接力：R（路由 / 信号）→ A（任务核心 / 虚拟屏 / 闸门 / 徽标 / 审计）→ B（三档 / 监视器坞）→ C（CDP 修复）→ P（策略层 + 平台抽象 + 文档）。
> 各棒交接报告：`docs/cu-round2.part-R.md`、`part-A.md`、`part-B.md`、`part-C.md`、`part-P.md`。
> **现场口径**：复测期间本机锁屏（`CGSSessionScreenIsLocked=1`），第三方靶 App 在 AX 内只有空壳 `AXApplication`；依赖真实靶窗 / 肉眼的项标 **未验证（锁屏）**，未伪造通过。证据等级：真机实测 / 离线自测 / 仅编译 / 未验证。

## R2.0 改动总览

| 棒 | 独占写权 | 主要落地 | 编译产物 | 证据目录 |
| --- | --- | --- | --- | --- |
| R | `helper.swift`、`main.swift` | 统一 pid 解析、direct 定向投递 + 回读校验、隔离拒绝、cursor/activate 闸口前置、信号独立队列退出 | `/tmp/cu-r2/R/laji-cu` | `docs/preview/round2-R/` |
| A | `taskcore.swift`、`helper.swift`、`shadow.m/h` | TaskRegistry / ActionFeed / DisplayAllocator / 主屏闸门 / 归位校验 / 徽标 / GeometryGuard | `/tmp/cu-r2/A/laji-cu` | `docs/preview/round2-A/` |
| B | `monitor.swift`、`policy.swift`、`main.swift` | 三档策略、UI 单实例锁、监视器坞 / 菜单栏 / 观测面板、布局分档与 LOD | `/tmp/cu-r2/B/laji-cu` | `docs/preview/round2-B/` |
| C | `cdp.swift` | eval 结构化保真、key 改 `Input.dispatchKeyEvent` 原生通道 | `/tmp/cu-r2/C/laji-cu` | 报告见 `part-C.md`，原始日志 `/tmp/cu-r2/C2/` |
| P | `policy.swift`、`platform.swift`、`helper.swift`/`taskcore.swift` 挂钩、`main.swift` 自测出口 | 任务状态机、通道回退、权限 UX、policy op、平台协议与能力矩阵、架构文档 | `/tmp/cu-r2/P/laji-cu` | `docs/preview/round2-P/` |

未触碰：用户自有 `laji-cu` 59372（stdin `/tmp/cu-in`）、豆包 32155、Chrome 3466、Electron dev 9333；Rust 侧代码本轮未改。

## R2.1 本轮（P 棒）验收结果

### R2.1.1 编译与既有能力回归

| # | 块 | 请求 / 操作 | 返回 / 证据 | 证据路径 | 结论 | 等级 |
| --- | --- | --- | --- | --- | --- | --- |
| P-1 | 编译 | `LAJI_CU_OUT=/tmp/cu-r2/P/laji-cu bash scripts/build-computer-use-helper.sh` | 退出 0；`warning:` 0 行、`error:` 0 行；自检 `status` `ok:true` | `round2-P/build-clean.log` | PASS | 仅编译 |
| P-2 | status | `{"op":"status"}`（headless） | `ok:true`；`policy.level=notify,source=default`；`tasks:[]`；`permission_advice.granted=true` | `round2-P/resp-a-1.json` | PASS | 真机实测（headless 回包） |
| P-3 | task list | `{"op":"task","action":"list"}` | `ok:true,count=0,tasks:[]` | `round2-P/resp-a-2.json` | PASS | 真机实测（headless 回包） |
| P-4 | policy status | `{"op":"policy","action":"status"}` | `ok:true,level=notify,source=default,fallbacks.total=0` | `round2-P/resp-a-3.json` | PASS | 真机实测（headless 回包） |
| P-5 | 实例存活 | `ps -p 59372` | 用户实例全程存活（PPID 1，ELAPSED 06:56:41） | `round2-P/instance-59372.txt` | PASS | 真机实测 |

### R2.1.2 policy 三档 / 落盘 / env 覆盖 / 非法值回落

| # | 请求 | 返回要点 | 证据路径 | 等级 |
| --- | --- | --- | --- | --- |
| P-6 | `policy set level=none` | `level=none,source=file,persisted=true` | `resp-a-4.json` | 真机实测（headless） |
| P-7 | `policy status`（none） | `level=none,source=file,fileRaw=none` | `resp-a-5.json` | 真机实测（headless） |
| P-8 | `policy set level=allow` | `level=allow,source=file,persisted=true` | `resp-a-9.json` | 真机实测（headless） |
| P-9 | `policy status`（allow） | `level=allow,source=file,fileRaw=allow` | `resp-a-10.json` | 真机实测（headless） |
| P-10 | `policy set level=bogus` | `level=notify,invalid:true,raw:"bogus"`，回落默认档 | `resp-a-11.json` | 真机实测（headless） |
| P-11 | `policy status`（回落后） | `level=notify,source=file` | `resp-a-12.json` | 真机实测（headless） |
| P-12 | 第二实例 `LAJI_CU_DISTURB=allow`（文件内 notify） | `source=env,resolved=allow,fileRaw=notify,envRaw=allow` | `resp-b-21.json`、`live-env-out.log` | 真机实测（headless） |

### R2.1.3 none 档闸门（E_FOCUS_REQUIRED）

档位 `none` 下，三条需要全局资源的路径均在事件投递前被拦：

| # | 请求 | 返回要点 | 证据路径 | 等级 |
| --- | --- | --- | --- | --- |
| P-13 | `{"op":"write","action":"focus"}` | `ok:false,code:E_FOCUS_REQUIRED,level:none,required:allow`；错误文案含切换请求体 | `resp-a-6.json` | 真机实测（headless 回包） |
| P-14 | `{"op":"write","action":"click_at","x":100,"y":100,"via":"cursor"}` | `ok:false,code:E_FOCUS_REQUIRED,level:none,required:allow` | `resp-a-7.json` | 真机实测（headless 回包） |
| P-15 | `{"op":"write","action":"scroll","dy":-300}` | `ok:false,code:E_FOCUS_REQUIRED,level:none,required:notify` | `resp-a-8.json` | 真机实测（headless 回包） |

### R2.1.4 状态机与通道回退（离线假执行器）

`--self-test state`，证据 `round2-P/selftest-state.json`。

| # | 场景 | 轨迹 / 结果 | 证据路径 | 等级 |
| --- | --- | --- | --- | --- |
| P-16 | AX 失败 → CDP 成功 | `plan→act(ax)→observe(ax,fail)→verify(ax,fail)→retry(cdp)→act(cdp)→observe(cdp,ok)→verify(cdp,ok)→done`；`final_channel=cdp,attempts=2`；回退 `ax→cdp: element_not_actionable` | `selftest-state.json`（recovered） | 离线自测 |
| P-17 | 三通道耗尽 | `attempts=3,ok=false`；`aggregated_reasons`：`ax: element_not_actionable`、`cdp: target_not_found`、`cursor: target_not_frontmost`，未吞错 | `selftest-state.json`（exhausted） | 离线自测 |
| P-18 | 回退统计 | `fallbacks.total=3`（ax:2, cdp:1），每次回退落一条 `fallback` 审计 | `selftest-state.json` | 离线自测 |

### R2.1.5 平台能力矩阵

`--self-test platform`，证据 `round2-P/selftest-platform.json`。

| 平台 | profile | 标注 | 结论 | 等级 |
| --- | --- | --- | --- | --- |
| macOS | `full` | `canBackgroundAX / canVirtualDisplay / canCDP / canInjectKeyboardToPid / canCaptureDisplay` = 真机验证（注 R/A/C 棒出处）；激活型键盘 = 仅实现 | 矩阵 JSON 结构完整，证据等级逐项落字段 | 离线自测（矩阵生成）；真机结论沿用前棒 |
| Windows | `foreground-only` | 五项能力 `supported:false,evidence:未在真机验证`；`foregroundInputOnly` 亦 unverified；无运行实现 | 协议默认桩抛 `E_PLATFORM_UNSUPPORTED`，无假装能跑的路径 | 未在真机验证 |

### R2.1.6 权限引导（强制未授权构造）

`--self-test permission`（强制 `axTrusted=false, screenCapture=false, inputTap=true`），证据 `round2-P/selftest-permission.json`：

- `granted:false,missing:["ax_trusted","screen_capture"]`；
- `actions` 两条中文步骤：辅助功能 / 屏幕录制路径、勾选进程、勾完重跑实例；
- item 带 `setting_path / tick / restart_needed / note`。真实本机三项已授权（`resp-a-1.json` 的 `permission_advice`）。

### R2.1.7 挂钩静态证明

证据 `round2-P/gate-proof.md`：

- `helper.swift:768`：`try PolicyGate.check(action:via:keyboardPolicy:)`，位于 `opWrite` 目标解析后、归位校验前。
- `taskcore.swift:327`：`guard FocusPolicy.shared.canShowBadge else { visible = false; return }`，位于 `BadgeOverlay.show()` 开头。

## R2.2 失败与限制（单列）

### R2-1（P1 · 平台限制）CDP 注入按键不触发浏览器 / 菜单层默认动作

- 沿用 part-C R1：macOS 有头 / 后台 Chrome 上，`Input.dispatchKeyEvent` 渲染器内编辑器级默认动作（字符、退格、方向键、Tab）生效；**Enter 隐式提交**与 **⌘A 全选**不走浏览器 / 菜单等价链路。
- 处置：原生按键序列照常发出（修掉原合成事件 `isTrusted=false`）；仅 Enter 与 mod+A 在渲染器侧补一次等价动作（`requestSubmit()` / `select()` 或 Range 选区），回包带 `submit` / `selectAll` 子结果区分通道。
- 未补全：复制 / 剪切 / 粘贴、关标签页、刷新等菜单级快捷键；需另走剪贴板 / 页面命令通道。
- 出处：`docs/cu-round2.part-C.md` 第 5 节 R1。

### R2-2（阻塞项 · 锁屏）真实靶窗 AX 子树不可读

- 现象：锁屏 / 会话降级态下，第三方靶 App 在 AX 里只有空壳 `AXApplication`，无窗口无子树、frame 0×0；系统应用 Finder 子树正常。
- 影响面：起任务、三屏互不重叠、并行串扰、徽标跟随、坞格画面 / 涟漪 / 红框、状态机接到真实动作等端到端用例**未验证（锁屏）**，未解前不记通过。
- 复跑：解锁后按 `docs/preview/round2-P/verify-live.sh` 与 part-B 第 5 节视觉清单重跑。

### R2-3（P2 · 环境边界）隐藏离屏窗口坐标点击 / 按窗截图不可用

- 沿用 part-R L1：隐藏离屏窗口不在 on-screen CGWindowList，`AXUIElementCopyElementAtPosition` 命不中（`ax_press_failed`），窗口号拿不到、截图回退全屏。
- 对照：影子屏内窗口坐标点击与按窗裁剪截图可用（part-R V2-2 / V5-3）。隐藏离屏靶只能走元素句柄 AXPress。

### R2-4（P1 边界）direct 投递到非 key 字段可能不落字

- 沿用 part-R L2：`postToPid` 投到目标进程，提交到字段依赖 key window + first responder；不满足时回读判 `type_unverified`，不虚报 typed。慢提交轮询窗口 400ms，`typed` 为回读时刻下界限。

### R2-5（环境限制）无 bundle 靶抬不起前台

- 沿用 part-R L3：shell 直起进程无 bundle，`activate()` 返回成功但前台不变；后台只能走 AXPress / 直投 / CDP。bundle 应用前台场景待解锁补测。

### R2-6（本轮未接通）状态机尚未挂到真实驱动通道

- `ActionPlanner` / `ActionExecutor` 协议与回退记录已落地并由离线假执行器验证；helper 的 ax / cdp 通道包成 executor 接入 planner 是下一步接线，本轮不冒充已接通。

## R2.3 修复前后对比（第一轮 F1–F4）

| 编号 | 主题 | 第一轮（R1 实测表现） | 第二轮（R2 实测 / 修复后） | 证据出处 |
| --- | --- | --- | --- | --- |
| F1 | 目标路由 | `typeText` 固定投全局 HID，不看 app/pid；缺省退化前台；无 bundle 进程连 pid 都查不到；回包 `typed` = 入参长度，落没落字都报成功 | 统一 `resolveTarget`：pid > app > 缺省前台，找不到抛 `target_not_found`；默认 `direct` 走 `postToPid` 定向投递；回读校验 `typed=实际新增字符`、`value_after`、`verified`，不落地报 `type_unverified`；后台 AXPress 连打 100/100、驱动侧 p50 27ms | part-R §V1–V6；`round2-R/target.log` |
| F2 | headless 信号退出 | `LAJI_CU_UI=0` 下 SIGTERM 杀不死，只能 `kill -9`；信号源挂 `.main` 队列，主线程卡在 `readLine()` 不泵 | 信号源改挂独立串行队列；清理路径回搬窗口 + 存状态后 `exit(0)`；TERM 26ms / INT 31ms / HUP 138ms 退出，状态文件清除、枚举只剩主屏 | part-R §V7-1/7-2/7-3 |
| F3 | CDP eval 结构化 | 对象 / 数组被 ObjC description 字符串化：`{a = 1; b = (2, 3);}`；`true→1`、`null→"<null>"` | 统一走 `JSONSerialization` 回写：对象 `{"a":1,"b":[2,3]}`、数组 `[1,"x",true,null]` 可 `JSON.parse`；数组 / 对象内布尔与 null 保真；标量口径兼容（数字 7、字符串原样、undefined→""） | part-C §2.1 |
| F4 | CDP key 通道 | 页面内 `el.dispatchEvent(new KeyboardEvent(...))`，`isTrusted=false`；return 不提交表单、cmd+a 不产生选区 | 改 `Input.dispatchKeyEvent` 原生通道：keyDown/char/keyUp，`windows/nativeVirtualKeyCode`、`code`、`modifiers`、`text` 齐全，`metaKey=true`、`modifiers=4`；字符 / 退格 / 方向键 / Tab 原生默认动作生效；Enter 提交计数 0→1、⌘A 选区 0–8（渲染器等价动作补全，见 R2-1） | part-C §3 |

> 第一轮其余 P2 项（越界 window 号钳位、`truncated` 双层口径、WebContent 缺 path、Unicode 合成键等）的复核状态以各棒报告为准；本轮 P 棒未改动这些路径。

## R2.4 本轮未覆盖 / 后续建议

- 解锁后补：三任务并行 100 动作 0 串扰、主屏逐像素 diff、徽标跟随与消失、坞 1/2/5 任务布局截图、失败红框 + 审计对账、监视器 CPU `<15%` 采样。
- 状态机接真实通道 executor；`policy` 档位与监视器 / 菜单勾选的联动回归。
- Windows 能力矩阵仅为接口声明；真实 Windows 后台输入走 `cua-driver` 插件，不在本驱动实现。
- 未做：无限画布、Windows 实现、Rust 侧改造。

