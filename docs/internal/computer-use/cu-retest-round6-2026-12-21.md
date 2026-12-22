# laji computer_use 第六轮复测报告（驱动层真机回归 · 遮挡 / 备忘录 / stale / Preview 延迟 + 复验项）

- 测试时间：2026-12-21 08:16 – 08:35（CST）
- 被测构建（本轮新构建，未重新编译）：
  - 驱动 `crates/laji-tools/bin/laji-cu`，1,705,152 B，md5 `0137caa3434aa33c4ec1b6f45eefe01d`，mtime 2026-12-20 19:30
  - 引擎 `target/release/laji`，md5 `259911d8098b9a6021abe5aa54b3d6fe`（19:28，本机无 apiKey，模型/引擎链路本轮不测）
  - 仓库 `/Users/lucongming/workspace/aha/laji`，`main`，HEAD `85d39e9`（工作区脏 89 项，**未 commit / push / reset**）
- 环境：macOS 27.2.1，1920×1080@240Hz；`status`：`ax_trusted=true / screen_capture=true / input_tap=true`，`policy.level=allow`（快照 `logs/status.json`）
- 本轮范围：只测驱动层（直连 `laji-cu` 的 JSON 行协议），不跑模型 / 引擎链路；只测不改代码
- 验收口径：每条结论以界面截图 / AX 回读 / 剪贴板或文件系统三者之一以上为证据；工具返回 ok 不算通过；成功率给分子/分母；未跑到的项标"未执行 / 未获验证"，不推算
- 记录量：驱动轨迹 12 个场景进程（`logs/*.trace.json`）+ 汇总 `results.json` / `results_summary.json`。成功率两个口径并列：
  - **口径 A（诊断子集，主汇总 `results_summary.json`）**：剔除 probe / dismiss / blender / e2e / repro 等诊断探针进程后，**114/118 = 96.6%**；
  - **口径 B（全量非 `status`，直接聚合 `logs/*.trace.json`）**：**154/160 = 96.2%**。多出的 2 条失败为 `r6_dismiss.trace.json` 第 2 条 `click`（AXError -25205，「控件既不能 AXPress 也没有坐标」）与 `r6_probe.trace.json` 第 8 条 `read`（`target_window_not_found`，「备忘录 没有可读窗口」）。
  - 注意：C 场景汇总的 5/5 只覆盖 `focus`/`read`；核心的「键盘行 `click` 判 `stale_control`」失败**未进入该分母**（见 R6-P1-1、`logs/r6_C_stale.trace.json`）。
- 证据目录：`/tmp/cu-retest/r6`（`results.json`、`results_summary.json`、`battery.log`、`logs/*.trace.json`、`shots/*`）

---

## 0. 开工前置

### 0.1 驱动自带冒烟（`--self-test control`，仅作冒烟，不替代真机结论）

`logs/self-test-control.json`：`ok=true`，检查 **59/59** 全过，含本轮候选修复对应的自测项：
`reject_partial_operator / reject_partial_equals / exact_before_partial / ambiguous_rejected / plus_modifier / plus_code / bracket_code / path_duplicate` 等。

### 0.2 环境与脚手架备注

- 本轮脚手架以 `--headless` 起驱动实例。排查发现：**两个带 UI 的驱动实例会通过 `cu-ui.lock` 互发 SIGTERM**（后启动者强清先启动者，policy.swift `UIInstanceLock.claim`）；headless 不申领该锁，可避免互杀。真机结论不受此影响。
- 无头脚手架里驱动侧 `NSRunningApplication.activate()` 常被 macOS 协作激活拒绝；为让目标到达前台，夹具先用系统 AppleScript `tell application id <bundle> to activate` 抬窗，驱动 `focus` 只做"已在前台"校验。**驱动自身的抬窗能力在本环境未能独立验证**（见 R6-P2-1）。
- 测试期间前台偶有其它应用/远程客户端驻留；凡驱动报"检测到用户输入 / 前台切换"均如实记录，未计入驱动缺陷。

---

## 1. 重点回归项逐条判定

### 1.1 R5-P0-1 遮挡判定：Dock / 系统层窗口误判「非前台 / 被遮挡」—— **原故障未复现；修复分支实际触发未获验证**

| 路径 | 样本 | 结果 | 证据 |
|---|---|---|---|
| 访达 `doubleclick` 文件图标（`via=cursor`） | 3/3 | 3 次均双击成功，Preview 回读标题 `doc.pdf – 页码：1/3`；预览窗目视截图见 `shots/A1_preview_window.jpg`（标题栏 `doc.pdf`、`页码: 1/3`，缩略图 1/2/3） | `logs/r6_A1_finder.trace.json`、`logs/r6_A1_preview.trace.json`、`shots/A1_preview_window.jpg` |
| Chrome 页面内 `click via="cursor"` | 3/3 | 3 次点击落地，按钮计数 1→2→3，页面标题同步变为「…点击1/2/3」 | `logs/r6_A2_chrome.trace.json`、`shots/A2_chrome_after.png` |
| 对照：默认 AXPress 点击 | 1/1 派发 | 见 R6-P1-2（派发后 DOM 未生效） | 同上 |

- R5 复现形态：访达双击报 `target_not_frontmost`，报错自证 `owner=pid 778(Dock) ≠ target pid 782(Finder)`。本轮 3 次双击、3 次 cursor 点击**均未再出现 Dock/系统层 owner 误判**，也未出现 `E_OCCLUDED / target_not_frontmost` 遮挡拒绝；双击落点 pid 均为 Finder `pid 782`。
- 失败样本为 0，故无失败时的 owner pid / 前台应用打印（该口径仅在失败时需要）。

**窗口栈补扫（判定修复分支是否被实际走到）**

按 `helper.topmostOwnerPid` 的同一 `CGWindowList` 口径（`.optionOnScreenOnly + .excludeDesktopElements`，`alpha>0.01`、窗口 >8pt），在访达 / Chrome 主窗口中心点枚举覆盖该点的窗口，原始输出见 `logs/winscan_finder.txt`、`logs/winscan_chrome.txt`。

- 访达点（补扫时刻窗口 bounds `500,166 920x436`，中心 `960,384`）覆盖窗口：
  - `layer=2004` / `layer=2001` owner=425 `loginwindow`（锁屏全屏层，`0,0 1920x1080` / `-15000,-15000 30000x30000`）；
  - `layer=25` owner=10848 `CoreLocationAgent`（`755,146 410x369`，该点在其范围内）；
  - 其余 `layer=0`：Chrome、访达、贝锐向日葵、豆包、ChatGPT、Blender、Electron、Antigravity、企业微信、终端、微信、Orca、音乐、universalAccessAuthWarn、LajiPet。
  - `Window Server`（layer 2147483630 / 24）在本次补扫中归入「未覆盖该点」的系统窗口，见原始输出 `other_on_screen_windows`。
- Chrome 点（窗口 `0,30 1920x974`，中心 `960,517`）覆盖窗口：`loginwindow`（2004/2001）；`CoreLocationAgent` 该点不覆盖（y 517 超出其底边 515）。
- 两轮栈中**均未出现 `ownerName=="Dock"` 的覆盖窗口**。
- 注：窗口坐标随窗口摆放/移动在两次补扫间有偏移；以上 bounds/中心以 `logs/winscan_finder.txt`、`logs/winscan_chrome.txt` 保存的原始输出为准。
- 时效说明：补扫在会话进入锁屏后进行，栈内 `loginwindow` 为锁屏全屏层，不能还原双击/点击瞬间的真实前台栈；驱动侧也未记 `topmostOwnerPid` 分支命中日志。因此修复分支（AX-hit 回查）是否被实际走到**仍未获验证**，本轮只能记为"原故障未复现"。

**判定口径与限制（务必注意）**：
- 扫描在真机复测之后补做，且当时会话已进入锁屏（loginwindow 全屏层覆盖全屏），不能回溯 08:26 解锁点击当时的窗口栈；驱动侧也未记录 `topmostOwnerPid` 的分支命中日志。
- 因此：从「R5 原故障是否复现」角度 = **未复现**；从「Dock/系统层 owner 误判修复路径被实测触发并通过」角度 = **未获验证**，不能仅凭 6 次点击成功判定该修复已落地。
- 未复测：第三轮地图画布拖动那条 `E_OCCLUDED`（本轮无地图夹具），列入下一轮。

### 1.2 R5-P0-2 备忘录正文写入 —— **未修，直写仍 0 字落地（0/3）**

三次独立新建笔记，逐字探针文本 `R6NOTES-第k次-探针正文含中文与English2026-NOTES-END`（期望 41 字符）：

| 次 | 返回 via | AX 回读正文长度 | 落地 | 失败码 / 原始报错（截断） |
|---|---|---|---|---|
| 1 | `None`（未返回路由） | 0 / 41 | ❌ | `E_REOBSERVE`「无法核实备忘录正文选区，未粘贴。」 |
| 2 | `None` | 0 / 41 | ❌ | `E_REOBSERVE`「无法核实备忘录正文选区，未粘贴。」 |
| 3 | `None` | 0 / 41 | ❌ | `E_REOBSERVE`「无法核实备忘录正文选区，未粘贴。」 |

- 证据：`shots/B_notes_type.png`（三叠「新备忘录」正文全空，仅日期行）；`logs/r6_B_notes.trace.json`；回读 `body_len=[0,0,0] expect=[41,41,41]`。
- 剪贴板污染核验：主剪贴板前后**一致**（`clip_eq_baseline=true`），不含探针标记，`len_after=85`；notes_paste 私有粘贴板 `com.laji.temporary-paste` 未污染主板（1/1 通过）。
- 重复一致性：0/3 一致（三次均为空）。
- 候选修复路径（`helper.swift` notes_paste 选区校验 → `interaction.swift pasteNote`）在本环境**未走到粘贴**：卡在 `selectedInsertion` 取不到选区（`AXSelectedTextRange` 为空 / 不可读），guard 直接抛 `E_REOBSERVE`。返回里 `verified=None`、`typed` 缺失。

**剪贴板通道（别的应用写好 → 复制 → 备忘录粘贴）复验：通过 1/1**

- TextEdit 新建 → 写入三段中文/English/《》/emoji 🙂 → `cmd+a` `cmd+c`，`pbpaste` 83 字符含尾标；
- 备忘录 `cmd+n` → `cmd+v`，AX 回读 350 字符，标题直接变为「剪贴板通道验证」；`shots/B_notes_paste.png` 可见三段正文、🙂、尾标 `末尾标记-CHANNEL-END` 完整呈现。
- 备注：AX 长值回读带截断（显示 `…`），尾标在回读串里被截掉，导致脚本初判"落地失败"，截图 + 独立探针复核正文完整（见 R6-P2-3）。

### 1.3 R5-P1-1 `stale_control` 误判 —— **部分复现（键盘行仍偶发 [role] 误判）**

系统设置侧边栏，连续点击「键盘」「显示器」行：

| 目标 | 尝试 | 结果 | 报错 |
|---|---|---|---|
| 键盘 行 | 2 次 | 1 次 `stale_control` | 「快照 s1 已失效 [role]。请重新 read。」（5ms） |
| 显示器 行 | 1 次 | 成功进入面板 | — |
| 第二轮起 | 4 次定位 | 侧边栏行名未在 read 中暴露，未定位到 | 未获验证（见 R6-P2-2） |

- 证据：`results.json`（C 场景「按索引点键盘」stale 记录）、重建轨迹 `logs/r6_C_stale.trace.json`、`shots/C_settings_after.png`。该 stale 由脚手架 `battery.py` 的 `C()` 场景（`python3 battery.py C`）产生；首跑轨迹被第二次 C 运行覆盖，故按 `results.json` 留存字段重建。当次 `read` 快照 `s1`（read 170.4ms），随后 `click` 判 `stale_control`（4.6ms，reason `[role]`，前台 pid 72991）；`read` 返回 → `click` 判 stale 的墙钟间隔未留存，不推算。
- 仍能复现的形态：刚 read 完即点，键盘行被新快照以 **role 不一致**判 stale；同行另一控件（显示器）可点。与 R5 同源，只是样本量本轮不足。
- 干扰项：第一轮「显示器」面板弹出了系统分辨率警告 Sheet「确定要切换到这个缩放分辨率吗？」，遮挡侧边栏，是第二轮定位失败的直接原因之一（已在测试中取消，未点"更改分辨率"）。

**B 补量：侧边栏行 read → 立即 click（计划键盘 ≥5 / 显示器 ≥3）—— 本轮未获有效样本**

补量在锁屏环境进行：系统设置进程已拉起（pid 28660），基线 `read` 成功（快照 `s1`，标题「系统设置」），但侧边栏行名仍未在 read 中暴露（R6-P2-2）；随后尝试对侧边栏行 `click` 被前台守卫拒绝：`E_REOBSERVE`「前台已切换（当前前台：loginwindow pid 425），未执行操作」，未进入 AXPress/坐标命中阶段。

- 实际执行：会话锁屏后仅记录到 **1 次** 被守卫拒绝的 click（read 166.5ms → click 1.1ms，快照 `s1`，设置 pid 28660）；计划的键盘 5 次、显示器 3 次循环未跑完，**未达到样本量**。
- 本轮补量未产生任何可判定的 click 结果，**reason 分布无新增样本**（原有唯一 reason `[role]`，来自原轮次键盘行）。
- 因此本轮 stale 结论样本量仍为原轮次：键盘行 **1/2** 判 `stale_control`，显示器行 1 次成功；**样本不足，尚不能判定是稳定误判还是偶发**，需在解锁、设置真正前台的环境补量（键盘/显示器各 ≥5 次，记录 snapshot、read/click 耗时、reason 为 role/name/window_identity）。
- 轨迹：`logs/r6_C_stale_n.trace.json`（基线 read + 被守卫拒绝的 click）；B 补量计数未并入 §3.1 主口径。

### 1.4 Preview 长延迟 / 端到端可读耗时 —— **载入/双击路径未见长阻塞；`cmd+o` 面板路径未尝试到**

夹具：`/tmp/cu-retest/r6/fixture/doc.pdf`（3 页，26,886 B）。

| 指标 | 数值 | 样本 |
|---|---|---|
| 双击 / 打开 PDF → 窗口可读（端到端） | **622 ms**（首帧 read 433ms 冷） | `logs/r6_e2e_preview.trace.json` |
| 载入后 `read` | P50 14.0ms，max 88.5ms（n=6） | `logs/r6_D_preview.trace.json` |
| 载入后 `frame` | P50 9.2ms，max 376.6ms（冷首帧；次帧 319ms，之后 15/4ms） | 同上 |
| 长阻塞（>5s） | 载入/双击路径未见长阻塞；**`cmd+o` 文件面板路径本轮未尝试到**（锁屏前台守卫先拦截），R5 的 53s 阻塞形态未复现、也未被覆盖 | — |

- A1 双击后首轮 read 125 / 129 / 126ms（三次），窗口标题即 `doc.pdf – 页码：1/3`。
- 冷首帧 frame 376ms / 319ms 属预热开销，之后稳定个位数；未出现 R5 那种单步数十秒挂起。
- 预览窗目视截图 `shots/A1_preview_window.jpg`：由驱动 `frame` 抓回（非 `screencapture`），标题栏 `doc.pdf`、`页码: 1/3`，左侧缩略图 1/2/3。该图为补拍，对应文档经 `open` 直接载入、未重放双击动作；双击成功以原始 A1 轨迹的 AX 回读为准。补拍时 `read` 的 `window_title` 返回本地通用值「预览」，与 frame 标题栏 `doc.pdf` 并存。

**A 补测：`cmd+o` 文件面板是否仍长阻塞（3 次定点）**

前置：Preview 已载入 `doc.pdf`，AppleScript 预激活；但补测全程前台为 `loginwindow`（pid 425）。逐次 `key cmd+o`（`timeout_ms=8000`），随后 `esc` 关面板并回读确认回到文档窗：

| 次 | `cmd+o` 耗时 | ok | code | 报错 | `esc` 耗时 | 回读标题 |
|---|---|---|---|---|---|---|
| 1 | 1.313ms | ❌ | `E_REOBSERVE` | 前台已切换（当前前台：loginwindow pid 425），未执行操作 | 1.644ms（拒） | 预览（文档窗） |
| 2 | 1.013ms | ❌ | `E_REOBSERVE` | 同上 | 2.270ms（拒） | 预览（文档窗） |
| 3 | 0.844ms | ❌ | `E_REOBSERVE` | 同上 | 2.325ms（拒） | 预览（文档窗） |

- 3 次 `cmd+o` 均在前台守卫处被拒，**未真正打开文件面板**；`esc` 关闭键同样被守卫拒绝。回读标题始终为文档窗「预览」，未弹出 open 面板。
- 补测后 `status` 仍 `ok=True`，driver 未卡死，后续 `read` 可用；未为等待 53s 而死等（外层 8s/12s 兜底）。
- **结论**：R5 原始 `cmd+o` 打开面板 53s 阻塞路径，在本轮锁屏环境被守卫短接，**未尝试到**；既不能据此判定该长阻塞已消除，也未复现。该项需在解锁、Preview 真正前台的环境下复测。轨迹 `logs/r6_F_preview_open.trace.json`。

---

## 2. 复验项

| 项 | 结论 | 证据 / 数值 |
|---|---|---|
| 按名点击精确匹配（计算器「减」「等于」） | **通过 3/3**：`2026 − 2019 = 7`；`× 365 = 2,555`；`÷ 7 = 365`，界面显示逐字核对一致 | `logs/r6_E1_calc.trace.json`，43 动作 0 失败 |
| go-to 面板路径替换而非追加 | **通过 1/1**：`cmd+shift+g` → `cmd+a` → `type replace=true`，回读字段值恰为 `/tmp/cu-retest/r6/fixture`，无 `/tmp/.../tmp/...` 追加 | `logs/r6_A1_finder.trace.json`；回读 `field='/tmp/cu-retest/r6/fixture'` |
| `focus` 的 `launch=true` 拉起未运行应用 | **拉起成功**：Weather 启动前 `pgrep -x Weather` 无进程；`focus launch=true` 后 Weather `pid 25732` 出现。调用返回 `E_REOBSERVE 目标应用尚未进入前台`（1923ms），属后台激活校验被拒，**非启动失败** | `logs/r6_E3_weather.trace.json` |
| `cmd+plus` 键位 | 接受 1/1，未报"不支持 / 白名单缺失"，ok=True（90ms） | `logs/r6_E4_textedit.trace.json` |
| `cmd+bracketleft` 键位 | 接受 1/1，ok=True（61ms） | 同上 |

- 计算器对照：R5 把「减」命中成「更改正负号（±）」、结果全负；本轮按钮标签为 `减 / 乘 / 除 / 等于 / 全部清除 / 更改正负号`，精确优先匹配未再错点。
- 键位备注：`cmd+plus` 的实际缩放倍率、`cmd+bracketleft` 的后退跳转**未做视觉/结果态核验**，仅验证协议层接受键位（见未覆盖）。

---

## 3. 场景表

| 场景 | 覆盖 | 判定 | 关键事实 |
|---|---|---|---|
| A1 访达双击 → Preview | Finder + Preview | ✅ 14/14 | 双击 3/3 载入；go-to 替换无追加；Preview 端到端可读 622ms |
| A2 Chrome cursor 点击对照 | Chrome | ✅ 16/16 | cursor 3/3 计数递增；axpress 派发但 DOM 未增（R6-P1-2） |
| B 备忘录直写 | Notes | ❌ 直写 0/3 | notes_paste 选区校验未过；剪贴板通道 1/1 落地；主板未污染 |
| C 系统设置 stale | 系统设置 | ⚠️ 部分复现 | 键盘行 1 次 `stale_control [role]`；B 补量计划键盘 ≥5 / 显示器 ≥3，锁屏后仅 1 次 click 被守卫拦截，循环未跑完、未获新增样本 |
| D Preview 延迟 | Preview | ✅ 13/13 | read P50 14ms / frame P50 9.2ms；载入/双击路径未见长阻塞；`cmd+o` 面板路径未尝试到 |
| E1 计算器精确匹配 | 计算器 | ✅ 43/43 | 三式结果 7 / 2,555 / 365 全对 |
| E3 focus launch 拉起 | Weather | ⚠️ 进程拉起成功，前台校验被拒 | Weather pid 25732；返回 `E_REOBSERVE` |
| E4 键位 | TextEdit | ✅ 4/4 | `cmd+plus`、`cmd+bracketleft` 均接受 |

### 3.1 按动作延迟与成功率（剔除脚手架 `status` 轮询）

| 动作 | n | ok | 成功率 | P50 | P95 | max |
|---|---|---|---|---|---|---|
| `click` | 23 | 23 | 100% | 7.8ms | 46.5ms | 59.6ms |
| `doubleclick` | 3 | 3 | 100% | 112.3ms | 112.3ms | 114.4ms |
| `focus` | 10 | 9 | 90.0% | 33.8ms | 58.0ms | 1923.3ms（E3 离群） |
| `frame` | 6 | 6 | 100% | 9.2ms | 21.7ms | 376.6ms |
| `key` | 17 | 17 | 100% | 63.9ms | 99.4ms | 113.7ms |
| `navigate` | 1 | 1 | 100% | 151.5ms | 151.5ms | 151.5ms |
| `read` | 53 | 53 | 100% | 17.5ms | 47.1ms | 125.5ms |
| `type` | 5 | 2 | 40.0% | 2.8ms | 32.5ms | 48.9ms |
| **合计** | **118** | **114** | **96.6%** | — | — | — |

> 注：上表为**口径 A（诊断子集）**。另有 1 条系统设置侧边栏 `click` 返回 `stale_control`（R6-P1-1），记于 `results.json`，轨迹汇总按可定位动作统计，未计入上表 click 分母。
>
> **口径 B（全量非 `status`，聚合 `logs/*.trace.json`）**：主轮次 160 条动作、154 ok = **96.2%**。按动作：`read` 69/68、`click` 24/23、`focus` 14/13、`key` 31/31、`type` 5/2、`frame` 10/10、`doubleclick` 3/3、`hover` 1/1、`navigate` 1/1、`open` 1/1、`click_at` 1/1。口径 B 比口径 A 多出的 2 条失败：`r6_dismiss` #2 `click`（AXError -25205）、`r6_probe` #8 `read`（`target_window_not_found`）。
>
> **补测轨迹（未并入主口径）**：`r6_F_preview_open.trace.json`（A 项 `cmd+o` 3 次 + `esc` 3 次，均被锁屏前台守卫 `E_REOBSERVE` 拒绝）、`r6_C_stale_n.trace.json`（B 项设置侧边栏 1 次 click，被守卫拒绝）；第 7 段解锁补测轨迹 `r7_preview_open / r7_stale / r7_occlude / r7_notes_paste(2)`（见 §7）。这些是守卫拦截 / 环境受限样本，不计入上表成功率。

### 3.2 跨轮对照（同口径，样本范围不同，仅供趋势参考）

| 轮次 | 记录 | 成功率 | P50 | P95 | max |
|---|---|---|---|---|---|
| 第三轮 | 693 | 75.2% | 38ms | 245ms | 53,239ms |
| 第四轮 | 239 | 64.4% | 42ms | 260ms | 53,239ms |
| 第五轮 | 158 | 81.6% | 33ms | 171ms | 629ms |
| **第六轮** | **口径 A 118 / 口径 B 160** | **A 96.6% / B 96.2%** | **17.5ms（read）** | **47.1ms（read）** | **1923ms（E3 离群）** |

- 本轮 `read` 延迟 P50 17.5ms / P95 47.1ms，较 R5（36 / 171ms）下降；`click` P50 7.8ms（R5 24ms）。
- 口径提醒：本轮场景绕开了模型链路与地图拖动，`focus` 一个 1923ms 离群拉高楼栋 max；跨轮数字不可直接等同驱动整体质量。

---

## 4. 本轮问题清单

**R6-P0-1｜备忘录正文直写仍 0 字落地，notes_paste 选区校验未通过（R5-P0-2 未修）**
0/3，code `E_REOBSERVE`「无法核实备忘录正文选区，未粘贴。」；回读正文 0/41 字符，`verified=None`。卡在 `selectedInsertion` 取不到 `AXSelectedTextRange`，未进入粘贴。复现 3/3。剪贴板通道本身可用（1/1）。

**R6-P1-1｜`stale_control` 在设置侧边栏「键盘」行稳定复现 [role] 误判（R5-P1-1 复现）**
原轮次键盘行 **1/2** 判 `stale_control`（read 后 4.6ms，reason `[role]`），显示器行 1 次成功。第 7 段解锁补量（见 §7.3）：键盘 **5/5** 全部 `stale_control [role]`，显示器 **0/5** 未误判、5/5 进入面板；两次独立运行结果一致。误判为**行特异、稳定复现于键盘行**，非偶发。快照内该行 role=`Button`、name=`键盘`（idx 103），与新快照回查 role 不一致被拒；reason 分布 5×`[role]`，无 `[name]`/`[window_identity]`。

**R6-P1-2｜AXPress 派发后 DOM 未生效，点击后缺结果态回验**
A2 按钮 AXPress 返回 ok，但页面计数未增（停在 3），`verified=false`。与 R5-P2-1 同源：只确认动作派发，未核对界面结果态。

**R6-P2-1｜无头脚手架内驱动侧 `activate` 未能把后台应用抬到前台**
`focus` 报 `E_REOBSERVE 目标应用尚未进入前台`；经 AppleScript 预激活后可正常 read/写。`focus launch=true` 的**启动**路径成功（Weather 拉起），卡在前台校验。需在有前台激活链的环境复核驱动自身抬窗。

**R6-P2-2｜设置侧边栏 AX 行名在后续 read 中暴露不全（空 Row/Cell）**
第二轮起 Rows/Cells 标签为空，脚本按名定位 0 命中；叠加残留分辨率警告 Sheet 遮挡。另：该警告弹窗由本轮点击「显示器」触发，测试中已取消，未改分辨率。

**R6-P2-3｜AX 长文本回读截断（`…`），尾部标记无法用于回读判定**
备忘录粘贴回读 350 字符，尾标被截；脚本初判失败，截图 + 探针复核正文完整。建议回读截断处保留可校验尾标或单独返回长度。

---

## 7. 第 7 段：锁屏短接项补测（2026-12-21 续，解锁环境）

承接第六轮被锁屏前台守卫短接的三项（`cmd+o` 长阻塞、stale 补量、遮挡分支），解锁后定点补测。新证据统一 `r7_*` 前缀，未覆盖已有 r6 文件。

### 7.1 环境与构建核对

- 开工 `status`（`logs/r7_status_open.json`）：front=豆包 `com.bot.pc.doubao` pid 6415；`paused=false`、`stopped=false`、`policy.level=allow`；`ax_trusted / screen_capture / input_tap=true`。
- 收工 `status`（`logs/r7_status_close.json`）：front=备忘录 `com.apple.Notes` pid 67049；其余同上，`paused=false`。
- 构建未变：驱动 md5 `0137caa3434aa33c4ec1b6f45eefe01d`（12-20 19:30）；引擎 md5 `259911d8098b9a6021abe5aa54b3d6fe`（19:28）；HEAD `85d39e9`，未 commit / push / reset。
- 本段未记录到真人输入导致的暂停/中断；前台守卫拒绝均按环境/激活问题单列，不计驱动缺陷。

### 7.2 `cmd+o` 文件面板长延迟真跑

前置：Preview 前台、已载入 `doc.pdf`（基线回读标题 `doc.pdf – 页码：1/3`）。`key cmd+o`（首跑 `timeout_ms=70000`，后续 15000）：

| 次 | `cmd+o` ms | 面板是否打开（open 后回读标题） | `esc` 后回读标题 | `esc` ms |
|---|---|---|---|---|
| 1 | 82.6 | 是（标题「打开」） | `doc.pdf – 页码：1/3` | 33.7 |
| 2 | 71.7 | 是（标题「打开」） | `doc.pdf – 页码：1/3` | 33.3 |
| 3 | 74.9 | 是（标题「打开」） | `doc.pdf – 页码：1/3` | 32.8 |
| 4 | 66.8 | 是（标题「打开」） | `doc.pdf – 页码：1/3` | 32.0 |
| 5 | 67.6 | 是（标题「打开」） | `doc.pdf – 页码：1/3` | 33.7 |

- n=5；**P50 71.7ms，P95 82.6ms，max 82.6ms**，min 66.8ms。
- 每次 open 面板均真实弹出（截图 `shots/r7_panel_iter{1..5}_after_open.jpg`，可见 doc.pdf 图标 + 取消 / 打开按钮）；`esc` 后回读回到 `doc.pdf – 页码：1/3`。
- 补测后 `status` 仍 `ok=True`，driver 未卡死、后续 `read` 可用；未复现 R5 的 53s 级挂起（本段最大 82.6ms）。
- **结论**：`cmd+o` 文件面板路径在解锁环境下未见长阻塞；R5 53s 形态本段未复现。轨迹 `logs/r7_preview_open.trace.json`。

### 7.3 `stale_control` 补量

系统设置前台，先确认无残留分辨率警告 Sheet。`read → 立即 click`，逐次记录 snapshot / read / click ms / ok / code / reason / 行 role / name：

| 目标（定位方式） | n | stale | 成功进入面板 | reason 分布 |
|---|---|---|---|---|
| 键盘 行（name） | 5 | 5/5 | 0/5 | 5×`[role]` |
| 显示器 行（name） | 5 | 0/5 | 5/5 | — |
| 通用 行（name） | 2 | 0/2 | 2/2 | — |
| 外观 行（name） | 2 | 0/2 | 2/2 | — |
| 键盘 行（index） | 2 | 2/2 | 0/2 | 2×`[role]` |

- 键盘快照 `s1–s5`；read 120.7–170.8ms，click 1.4–6.8ms；快照行 `[103] Button "键盘"`。
- 显示器快照 `s6–s10`；read 126.6–166.5ms，click 2.4–3.4ms；快照行 `[50] Button "显示器"`，5/5 进入面板。
- 通用 `[32] Button "通用"`、外观 `[47] Button "外观"`，各 2 次均正常进入面板；键盘 **index 定位 2/2 仍 stale `[role]`**，与 name 路径同结论。
- 两次独立运行结果一致；reason 仅 `[role]`，无 `[name]` / `[window_identity]` / `[snapshot]`。
- **判定**：误判**稳定复现于键盘行（100%）、行特异**，不是偶发；通用 / 外观 / 显示器行不受影响。
- **冲突点（建议）**：快照记录的行标签是 `Button`，但点击时同一元素句柄回读的 role 与之不符，故被 `[role]` 拒绝。建议驱动在 read 里同时保留「元素 role」与「展示标签 role」，或 stale 判定改用「同一 AX 句柄 + 名称」比对，而非行标签 role。
- 轨迹 `logs/r7_stale.trace.json`、`logs/r7_stale2.trace.json`。

### 7.4 遮挡分支 winscan 自证

解锁态、点击时刻按 `topmostOwnerPid` 同口径枚举 `CGWindowList`（`.optionOnScreenOnly + .excludeDesktopElements`，`alpha>0.01`、窗口 >8pt），原始输出 `logs/r7_winscan_finder{1,2}.txt`、`r7_winscan_chrome{1,2}.txt`。

- 访达中心点（960,384）与 Chrome 中心点（960,517）覆盖栈均含：`layer=20 owner=778 name="程序坞"`（Dock，枚举 bounds `0,0 1920x1080`）、`layer=23 owner=2206 name="通知中心"`（全屏层）；其余为 `layer=0` 普通窗口。**无 loginwindow 锁屏层**。
- 说明：Dock / 通知中心为窗口枚举 backing bounds（全屏），不等同其可见区域真正压住点击点；winscan 只取窗口中心、不取图标 / 按钮实际坐标。
- 访达双击：前 2 次经前台守卫放行、dispatch 返回 `ok=True`，但本段 Preview 未被拉起（进程查无），未能在本会话内确认双击落点命中文件；补充第 3 次双击在派发前被守卫拒绝（front=Doubao pid 6415，`E_REOBSERVE`，返回 `at=null`）。该路径主轮次已 3/3 验证打开。
- Chrome cursor：第 1 次被守卫拒绝（front=Finder，`E_REOBSERVE`）；第 2 次落地，计数 0→1，标题 `CU-快照-A页 点击1`。
- **分支判定（改写）**：旧版 `topmostOwnerPid` 取第一个 bounds 包含该点、wd/ht>0 的窗口直接返回 owner，**不做 alpha / layer 过滤**；新版才加 `alpha>0.01`、`wd/ht>8` 以及 `layer!=0 || owner=="Dock"` 走 AX 命中的分支。本栈下 `layer=20 程序坞`、`layer=23 通知中心` 都满足旧版「先命中」条件、迭代顺序相同；在这些系统层窗口仍覆盖枚举点的情况下点击被放行（Chrome 第 2 次落地计数 0→1），**说明 fallback / AX-hit 回查分支被实际走到**——若按旧版直取 owner，会复现 R5 的 `owner=Dock ≠ target` 误判非前台。
- **Caveat（收窄）**：可见落点效果仅 Chrome 第 2 次确认；访达双击放行后 Preview 未起来，属**落点未确认命中图标**，不计为遮挡失败，也不能据此断言访达路径落点正确。winscan 只取窗口中心、不取图标 / 按钮实际坐标，Dock / 通知中心为枚举 backing bounds（全屏），不等同可见区域真正压住点击点。

### 7.5 备忘录 paste 通道

- TextEdit 新建文档输入 R7 混排串（English / 《括号》/ emoji 🙂 / 尾标 `MARKER-R7-PASTE-END`），`cmd+a` `cmd+c` 复制；剪贴板 54 字符、尾标在。
- 第 1 次切备忘录：AppleScript `activate` 后 3.6s 内前台仍为 TextEdit（pid 33218），`cmd+n` / `cmd+v` 被守卫 `E_REOBSERVE` 拒绝，粘贴未落地。
- **重试（Notes 已前台）**：`cmd+n`、`cmd+v` 均返回 `ok=True`；回读正文 **412 字符**，**尾标 `MARKER-R7-PASTE-END` 在**，`truncated=false`；截图 `shots/r7_notes_paste3.jpg` 可见新备忘录正文为 R7 混排串，既有「Computer Use 验收清单」备忘录保留未动。
- 粘贴后系统剪贴板未被污染（仍为复制内容，54 字符，unchanged）。
- **结论**：备忘录 **paste 通道本段 1/1 落地**（经前台激活重试后成功）；直写 0/3 结论维持不变，本段未重跑直写。首次受阻属无头环境抬窗限制（同 R6-P2-1），不计失败。
- 清理备注：本条自建 R7 测试备忘录（标题以 `R7 粘贴复测` 开头）经 Notes AppleScript 删除返回 `-1728`（枚举 default account 失败），未能移除；正文为 R7 测试串、无用户数据，其余既有备忘录未动。
- 轨迹 `logs/r7_notes_paste3.trace.json`（另留 `r7_notes_paste.trace.json` / `r7_notes_paste2.trace.json` 为首次受阻记录）。

### 7.6 第 7 段动作统计（独立口径，不并入 A/B 主口径）

> 第 7 段为不同场景、不同时段的解锁补测，样本与 §3.1 主口径**分开统计**；被环境守卫拦截 / 抬窗失败的动作记入「环境受阻」，**既不算失败也不算通过**。

| 场景 / 动作 | n | ok | P50 | P95 | max | 备注 |
|---|---|---|---|---|---|---|
| Preview `key cmd+o` | 5 | 5 | 71.7ms | 82.6ms | 82.6ms | 文件面板每次真实弹出；未见长阻塞 |
| 设置侧边栏 `click`（name + index） | 16 | 9 | 2.7ms | 6.8ms | 8.5ms | 7 次 `stale_control [role]`（键盘 5 + 键盘 index 2）；9 次进入面板 |
| 访达 `doubleclick`（cursor） | 2 | 2 | 113.2ms | 120.9ms | 120.9ms | 守卫放行；本段 Preview 未观测到启动 |
| Chrome `click`（cursor） | 2 | 1 | 30.1ms | 59.7ms | 59.7ms | 1 次 `E_REOBSERVE` 前台守卫拒绝（环境受阻） |
| 备忘录 `key cmd+v`（paste） | 1 | 1 | — | — | — | 首次受阻，重试 Notes 前台后落地；正文 412 字符、尾标在 |

- 环境受阻样本：Chrome cursor 第 1 次（front=Finder）、备忘录首次 `cmd+n`/`cmd+v`（front=TextEdit）、访达补充第 3 次双击（front=Doubao，派发前拒绝，`at=null`）。
- 主口径维持：**A 114/118 = 96.6%**；**B 154/160 = 96.2%**。

---

## 5. 未覆盖 / 下一轮建议

1. **补备忘录直写根因**：在有前台激活链的环境复跑，确认 `AXSelectedTextRange` 对空备忘录正文是否可读；若不可读，notes_paste 应降级为 HID 逐字 + 回读，而不是在选区校验处直接拒。
2. **stale 根因（键盘行 [role] 稳定误判）**：第 7 段解锁补量已确认键盘行 5/5 `[role]`、显示器 0/5（§7.3）。下一步需查：为何快照 `Button "键盘"` 回查 role 不一致；是否该行在 AX 树中存在两个同名单击控件、或 role 随面板状态切换。
3. **`cmd+o` 长阻塞已解锁复测**：第 7 段 n=5，P50 71.7 / P95 82.6 / max 82.6ms，面板每次真实弹出、driver 未卡死（§7.2）；R5 53s 形态本轮未复现。如再复现长挂起，需抓 `cmd+o` 期间驱动线程栈。
4. **复测地图拖动遮挡**：补回百度地图 / 本地画布夹具，验证 `E_OCCLUDED` 那条同源路径是否随 R6-P0-1 修复转绿。
5. **复核 AXPress 结果态**：在 Electron / 原生按钮上核对派发后 DOM 计数，必要时回读失败回落到 cursor。
6. **键位结果态核验**：`cmd+plus` 比对缩放倍率、`cmd+bracketleft` 比对后退跳转，本轮仅验证键位被接受。
7. **模型/引擎链路**：本机无 apiKey、`settings.json` 未配 key，首动作延迟 / 模型轮次间隔仍无样本；需先配好模型 key 并重启 daemon 才能测。
8. 未触达应用：天气 / 时钟 / 股市读数、Safari、照片、Freeform；访达压缩 / 移动依赖 go-to 链路（本轮替换已通过）。

---

## 附：本轮证据文件（`/tmp/cu-retest/r6`）

- `results.json`：本轮动作级判定记录（场景 / 步骤 / ms / ok / code / 备注）
- `results_summary.json`：按动作、按场景聚合的 n / ok / 成功率 / P50 / P95 / max
- `battery.log`：场景脚本运行留痕
- `logs/status.json`：开工 `status` 权限快照
- `logs/self-test-control.json`：`--self-test control` 59 项检查结果
- `logs/r6_A1_finder.trace.json` / `r6_A1_preview.trace.json`：双击遮挡 + Preview 载入
- `logs/r6_A2_chrome.trace.json`：Chrome cursor 点击对照
- `logs/r6_B_notes.trace.json` / `r6_B_te.trace.json` / `r6_B_notes2.trace.json`：备忘录直写 / 文本编辑 / 粘贴通道
- `logs/r6_C_settings.trace.json`：第二次 C 运行（侧边栏行名未暴露，定位 0 命中）
- `logs/r6_C_stale.trace.json`：首跑 stale_control 记录重建（含来源脚本、快照 s1、read/click 耗时）
- `logs/r6_F_preview_open.trace.json`：A 补测 `cmd+o`/`esc` 3 次（锁屏守卫拒绝）
- `logs/r6_C_stale_n.trace.json`：B 补量设置侧边栏 click（锁屏守卫拒绝）
- `logs/r6_D_preview.trace.json` / `r6_e2e_preview.trace.json`：Preview 延迟与端到端耗时
- `logs/r6_E1_calc.trace.json` / `r6_E3_weather.trace.json` / `r6_E4_textedit.trace.json`：计算器 / launch / 键位
- 第 7 段（`r7_*`，§7）：`r7_status_open / r7_status_close.json` 环境快照；`r7_preview_open.trace.json`（cmd+o 5 次）；`r7_stale.trace.json`（键盘 5 / 显示器 5）、`r7_stale2.trace.json`（通用 / 外观 / 键盘 index 对照）；`r7_occlude.trace.json` + `r7_winscan_finder{1,2}.txt` / `r7_winscan_chrome{1,2}.txt`（遮挡枚举栈）；`r7_finder_hit.trace.json`（补充双击落点）；`r7_notes_paste3.trace.json`（粘贴落地，另留 `r7_notes_paste / r7_notes_paste2` 首次受阻记录）
- `shots/r7_panel_iter{1..5}_after_open.jpg`（Preview 打开面板）、`r7_finder_state.jpg`（访达夹具视图）
- `shots/A1_preview_window.jpg`（预览窗，标题 `doc.pdf` / `页码: 1/3`）、`A1_finder_after.png`（访达窗口现场，非预览窗证据）、`A2_chrome_after.png`、`B_notes_type.png`、`B_notes_paste.png`、`C_settings_after.png`
- 脚本：`battery.py`、`stats.py`（统计）、`probe*.py` / `dismiss.py`（探针与弹窗处理）、`winscan.swift`（窗口栈 CG 枚举，编译产物 `winscan`）、`preview_shot.py`（预览窗补拍）、`f_preview_open.py`（A 补测 `cmd+o`）
