# laji-cu 第二轮 TRY 棒：三任务隔离试用实例 + 坞 v2 三态（本轮交接）

> 范围：查清试用驱动为何无声退出并加进程看护；按原型 `docs/preview/cu-spaces-bar.html` 把坞 v2 三态
> （展开横带 / 收起药丸 / 920 大弹框 / 全屏接管 / 右键菜单 / 审批弹层）移植进 Swift `monitor.swift`；
> 干净重启试用实例、重挂三块虚拟屏，交付六张真机图。
> 口径：真机未取证 / 未落地的项标 **未落地 / 部分**，不写「通过」。证据目录：`docs/preview/try/`。

## 0. 一句话结论

- **试用实例现在能上手试**：驱动 pid **19031** 存活（`STAT S`，`running=3`），三块靶屏在跑，坞 v2 六态均可经协议钩子拉起并截图。
- **驱动退出根因已定位**：不是被清理循环误杀，而是 **窗口排序在非主线程调用**触发 AppKit 内部断言崩溃
  （`EXC_BREAKPOINT / SIGTRAP`，`exc handler` 自陷）。栈：`opMonitor → MonitorDock.applyVisibility → NSWindow.hideState.setter → _NSSafeOrderFront/_reallyDoOrderWindow`。
  已修：可见性裁决 `applyVisibility()` 强制回主线程；关弹框 / 退出接管同步置空 id，去掉异步置空竞态；`setTakeover` 同时清 `modalID`。
- **坞 v2 三态已落地并取证**：展开横带（200×125 缩略图 + 标签 + 状态点 + `+`）、38px 药丸、920 大弹框、
  `⋯` 右键菜单、全屏接管、审批弹层，六张真机图见 §8。缩略图与弹框/接管共用同一份抓到的整屏 CGImage 缓存（单一渲染源等比缩放，无两套画面）。
- **仍受限**：macOS 屏幕录制 TCC 弹窗（手形图标，`com.bot.pc.doubao.browser.agentinfra` 申请录屏/音频）一直浮在主屏中央，
  遮住弹框 / 菜单 / 接管 / 审批的中部；按「不移动真光标、不抬窗」边界未代点，需用户在系统弹窗里手动允许/关闭后复拍中央区域。

## 1. 二进制指纹

| 件 | 路径 | 大小 | 时间 | md5 |
| --- | --- | --- | --- | --- |
| 本轮二进制 | `crates/laji-tools/bin/laji-cu` | 1 011 400 B | 2026-12-05 12:19 | `1782d105b12a4ca9fa6d83e19efd190f` |

编译：`bash scripts/build-computer-use-helper.sh`（`swiftc -O -swift-version 5`，链 `shadow.o`）。
产物自检：`{"op":"status"}` 可起、可回包。

## 2. 试用实例与三任务身份（本轮稳态，12:21 回包）

驱动 pidfile `~/.laji/cu-try.pid`（记录 **19031**，存活）；fifo `~/.laji/cu-try.fifo`；
stdout `~/.laji/cu-try.out`；stderr `~/.laji/cu-try.err`。

| code | 任务 id | 应用 | 靶 pid | 身份色 | displayID | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| dev-01 | `bd325976` | Google Chrome | 12097 | `#ff9f0a` | 184 | running |
| dev-02 | `1e35fc0f` | 文本编辑 / TextEdit | 17810 | `#0a84ff` | 185 | running |
| dev-03 | `37e37dcc` | CUTarget（自建靶） | 12103 | `#30d158` | 186 | running |

- 主屏 displayID 4，bounds `[0,0,1920,1080]`；三块虚拟屏互不重叠，典型 bounds `[-4320,0] / [-2880,0] / [-1440,0]`，1440×900。
- 最后一次 `monitor status`：`stripVisible=true`，`modal/take/miniVisible=false`，`expanded=true`，`cellCount=3`，`running=3`，`takeover=null`，`frame=[1144,91,756,175]`，`cellSize=[200,125]`。
- 审计 / 壁纸：`~/.laji/tasks/<任务id>/audit.jsonl`、`wallpaper.png`。

## 3. 进程与环境边界（已核）

- 全程只留 **一个** 在跑的 `laji-cu`（19031）；无自检 / 临时实例残留。
- `caffeinate -d`（pid **1762**）保留未动。
- **未触碰**：用户主 Chrome（pid 3466）、主 TextEdit（pid 23277）；未 activate / 抬窗 / 移动真光标；主屏除坞外无自家泄漏窗口。
- 靶进程复用：Chrome 12097、CUTarget 12103 跨重启保留；TextEdit 陈旧多窗已清，靶进程重启为 17810（只杀靶实例，未动主程序）。

## 4. 驱动退出根因（本轮查清）

崩溃报告：`~/Library/Logs/DiagnosticReports/laji-cu-2026-12-05-120909.ips`（pid 17103）。

- 异常：`EXC_BREAKPOINT` / `SIGTRAP`，`termination.code=5`（Trace/BPT trap），`byProc=exc handler`。
- 故障线程帧（自底向上）：
  `runInputLoop → opMonitor → MonitorDock.applyVisibility() → NSWindow.hideState.setter →
  -[NSWindow _doOrderWindow:] → _NSSafeOrderFront → _NSWMSafeOrderFront → _NSWMTransactionAddOrderingAction… → performTransactionUsingBlock`。
- 结论：`orderFront/orderOut` 属 AppKit 窗口排序，**只能在主线程**调用；协议输入线程直接触发面板可见性切换时，
  窗口协调器内部断言自陷。此前「无 `.ips`、无声退出」的判断有误——`.ips` 实际存在，只是早先未按 pid 对到本轮进程。

### 本轮配套修复（`monitor.swift`）

| 问题 | 修复 |
| --- | --- |
| off-main 排序崩溃 | `applyVisibility()` 入口 `Thread.isMainThread` 兜底，非主线程派回主队列再排序 |
| 可见性方向反转：scrim/modal/take 被写成 `!=nil` 赋给「隐藏」属性，启动即把遮罩/弹框/接管漏到主屏 | 改为 `hideState = modalID == nil` / `takeoverID == nil` 等隐藏判定，唯一裁决点集中到 `applyVisibility()` |
| `closeModal/exitTakeover` 异步置空 id，被上一轮空状态排进主队列，晚一步清掉刚打开的 modalID | 改为同步置空 id，主线程兜底交给 `applyVisibility()` |
| `setTakeover` 没清 `modalID`，弹框压在接管层上 | 接管时同时 `modalID=nil` |
| 看护缺失 | `helper.swift`：`cuLog` 时间戳 stderr 日志、未捕获异常 handler（名/原因/栈）、SIGTERM/INT/HUP 收尾日志 + 栈回溯、`atexit` 标记、启动前 `watchForDeadInstance`（旧 pid 已死打 `instance_died`） |

## 5. 坞 v2 落地对照（原型 `cu-spaces-bar.html`）

| 原型要求 | 落地情况 |
| --- | --- |
| 展开态横带 200×125 + 标签 + 状态点 + 选中 2px 白描边 + 末尾 `+` + 圆形 `⌄` | 已落地取证（v1）；`⌄` 收起钮在横带末端 |
| 收起态 38px 药丸 `● ● ● n 台在跑 … ⌃`，点击恢复，**不自动隐藏** | 已落地取证（v2）；手动收起，无自动隐藏 |
| 大弹框居中 920px + 遮罩；顶栏状态点 + 标题 + 通道 + 耗时 + `步骤 n/7` + `✕`；大画面 920×575；底栏人话步骤 + `⋯/暂停/停止/接管⤢`；点遮罩关闭 | 已落地取证（v3）；遮罩点按关闭已接线 |
| `⋯` 右键菜单：打开详情 / 接管这台 / 暂停 / 停止并收回窗口 | 已落地取证（v4） |
| 全屏接管（不叠弹框）；顶栏 暂停 / 停止 / 归还(Esc) | 已落地取证（v5） |
| 审批弹层：拒绝 / 允许一次 / 总是允许 | 已落地取证（v6） |
| 同一画面等比缩放（缩略图与弹框同一 1440×900 基准，不两套渲染） | 已落地：共用 `images[id]` 的 CGImage 缓存，缩略图 / 弹框 / 接管从同一帧等比缩放 |
| 暂停整屏压暗 + 左上 `已暂停 · 等你继续` | 代码已接暂停态文案，真机压暗叠加 **未单独取证** |
| 键位 `⌥D` 收起/展开、`⌥1..9` 切任务、`空格` 暂停、`Esc` 逐层返回 | 键位监视器已装；逐层返回链路 **未逐键真机取证** |
| `+` 应用选择器（Chrome/VSCode/终端…） | **未落地**（横带 `+` 为占位，未接应用列表与选择） |
| 界面无假指标（CPU/内存/网络/成功率） | 已守：界面只出通道 / 耗时 / 步骤 / 人话动作，无资源指标 |

## 6. 已知遗留 / 风险

1. **TCC 录屏弹窗遮挡**：系统手形弹窗申请录屏 + 系统音频，浮在主屏中央，遮住 v3/v4/v5/v6 中部。
   属系统授权层，按边界未代点；用户在「允许 / 打开系统设置」处理后，中央区域可复拍。
2. **虚拟屏几何分配漂移**：本轮 TextEdit 窗口落到了 CUTarget 所在屏（display 186）旁，`[-2880]` 屏空；
   按既定边界未再动搬窗/几何守卫逻辑。`dev-01` Chrome 最新 list 里 `screenEmpty=true` 标记与整屏实际有窗口不一致，待核。
3. **输入循环偶发卡住**：早先会话出现过一次 busy 拒绝后 `readLine` 不再回包，靠重启恢复；根因未定位，本轮未复现。
4. **启动头一两拍一次性竞态**：守卫在目标 pid 登记进 registry 前，可能把自家窗口当第三方驱逐一次，随后自解析；稳态不 churn。
5. **Chrome 独立 profile**：首启窗口帧可能读到全零，三路搬窗全败报 `E_WINDOW_MOVE_FAILED`；处理：抹 `/tmp/cu-chrome-profile` 重建、`open` 后 sleep 5s，probe 确认帧非零再 start。
6. **TextEdit 必须带文件参数**：`open -g -na TextEdit <file>`，否则第二实例无 AX 窗口；多文档窗会堆叠进自己的屏。

## 7. 协议钩子（本轮新增，见 `docs/cu-quickstart.md` §6b）

`monitor` 动作在原 `fold/unfold/status/takeover/release/tier` 之外新增：

- `open`（`id`=任务主键）→ 920 大弹框，回包 `{"modal":"<id>"}`
- `menu`（`id`=任务主键）→ `⋯` 右键菜单，回包 `{"menu":"<id>"}`
- `approval`（`app`=应用名）→ 审批弹层，回包 `{"approval":"<app>"}`
- `close`（无参）→ 关弹框 + 退出接管，复位坞

口径：信封 `id` 字段同时充当 stop/takeover/open/menu 的任务 id；**不要塞第二个请求号**，JSON 重复 `id` 键会被解析吞掉。

## 8. 证据清单（`docs/preview/try/`）

| 文件 | 内容 | 取证状态 |
| --- | --- | --- |
| `v1-strip.png` | 展开态三任务横带：dev-02 文本编辑 / dev-01 Chrome（橙选中）/ dev-03 CUTarget + 标签 + 状态点 + `+` | 已目检 |
| `v2-pill.png` | 收起态药丸：三绿点 +「3 台在跑」+ ⌃ | 已目检 |
| `v3-modal.png` | 920 大弹框：顶栏 `dev-01 · Google Chrome` + ✕，大画面 Chrome about:blank（菜单栏/地址栏/角标），底栏 `⋯/暂停/停止/接管⤢` | 已目检；中部被 TCC 弹窗遮挡 |
| `v4-menu.png` | `⋯` 菜单：打开详情 / 接管这台 / 暂停 / 停止并收回窗口（红） | 已目检；上部被 TCC 弹窗遮挡 |
| `v5-takeover.png` | 全屏接管：顶栏标题 + `AX · 步骤 –/7 · 你正在用，Laji 已交出手` + 暂停/停止/归还(Esc)，大画面 + 角标 | 已目检；中部被 TCC 弹窗遮挡 |
| `v6-approval.png` | 审批弹层：说明文案 + 拒绝 / 允许一次 / 总是允许 | 已目检；上部被 TCC 弹窗遮挡 |
| `screen-184/185/186.png` | 三块虚拟屏整屏抓取（1440×900） | 已目检 |

## 9. 复跑 / 接续步骤

1. 复拍中央区域前，先在系统 TCC 弹窗手动允许录屏/音频（或在系统设置里勾选进程）。
2. 重跑三态：`open <id>` → `menu <id>` → `takeover <id>` → `release` → `approval`；`close` 复位。
3. 待补：`+` 应用选择器、暂停压暗叠加与逐键键位真机取证；核 `screenEmpty` 标记与几何分配漂移。
4. 若驱动再次退出：先读 `~/.laji/cu-try.err` 尾部看护日志（信号名 / 异常 / 栈），再对 `~/Library/Logs/DiagnosticReports/laji-cu-*.ips` 的故障线程帧定位。
