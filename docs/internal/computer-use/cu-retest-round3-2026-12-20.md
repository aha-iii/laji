# laji computer_use · 第三轮真机复测报告（2026-12-20）

> 复测依据：`docs/internal/computer-use/cu-retest-2026-12-20.md` 第 65–80 行「第三轮复测补充」（优先级最高）。
> 约束：只用隔离测试数据；未发送任何邮件、未触碰真实邮箱/既有草稿；未修改任何代码；所有结论以**实际界面/文件系统结果**验收，不以工具返回 `ok` 为准。

## 1. 被测构建与环境

| 项 | 值 |
|---|---|
| 仓库 / 分支 | `/Users/lucongming/workspace/aha/laji`，`main`，HEAD `85d39e9`（脏 89 项未提交） |
| 驱动 | `crates/laji-tools/bin/laji-cu`，1,663,944 B，15:37，md5 `00c7cc16edf5ec2c2bb5ea8ac3bc475b`（上一轮 15:15 为 `93825898…`） |
| 构建命令 | `bash scripts/build-computer-use-helper.sh`（末尾自检 `status`） |
| Release 引擎 | `target/release/laji`，24,828,560 B，15:31（`cargo build -p laji --release` 报 up-to-date） |
| 系统 | macOS 27.2.1 (26B131)，1920×1080@240Hz |
| 权限态 | `ax_trusted / screen_capture / input_tap` 全 true，`policy.level=allow`，`pause_on_human=false`，`human_idle_ms=null`，`version 0.1.0` |
| 本轮源码改动（读码确认） | `interaction.swift` 15:31、`main.swift` 15:30、`helper.swift` 15:29、`controlbar.swift` 15:26；复测文档扩至 10,897 B |

**模型链路未测**：`~/.config/laji/config.toml` 缺失、`settings.json` 无 apiKey、`8799/11434` 端点无服务、旧 daemon 为旧引擎且未获授权重启 → 本轮为**驱动级**真机复测，**跨轮延迟（首动作→模型决策→第二动作）无样本**，见 §7。

## 2. 第三轮六项重点：逐项判定

### 2.1 千字长文完整性 —— ✅ 通过（第二轮 P0-1 已消除）

| 规模 | 结果 | 耗时 | 投递路径 | 逐字比对 |
|---|---|---|---|---|
| 310 字 | ok | 18 ms | `ax_selected_text` | 295/295 一致 |
| 680 字 | ok | 46 ms | `ax_selected_text` | 676/676 一致 |
| 867 字 | ok | 46 ms | `ax_selected_text` | 869/869 一致 |
| 1104 字 | ok | 39 ms | `ax_selected_text` | 1107/1107 一致 |
| 2000 字 | ok | 48 ms | `ax_selected_text` | 1969/1969 一致 |

- 样本含中文、English、数字、emoji、连续空行，尾部标记 `末尾标记-END` 全部保留（与剪贴板逐字 diff，不依赖 `ok`）。
- 选区替换变体（先写前后标记再全选替换）：310/867/1104 三档同样 `via=ax_selected_text`、26–32 ms、逐字一致。
- **反转事实（新问题，见 P1-3）**：短文本 63/64/65 字在**冷窗口（未聚焦）**下 `type` 全部失败（225–232 ms，`E_WRITE_UNCERTAIN`/`AX_PENDING`，实际写入 **0 字**）；同字数加一次 `key right` 预热后全部成功（107–131 ms，`via=hid`，内容一致）。即：长文走 AX 直写、与焦点无关；短文本走 hid 路径、强依赖既有焦点。

### 2.2 失败后恢复 —— ⚠️ 部分通过

| 子项 | 结果 | 证据 |
|---|---|---|
| 前台切走后仍投递（第二轮 P2-9） | ✅ 已修 | 切到 Finder 后对 TextEdit 发 `type` → **8 ms `E_REOBSERVE`「前台已切换，未执行操作」**，且**不设 guard**：随后 `cmd+a/cmd+c/cmd+b/delete/cmd+v/right/再次 type` 全部 ok |
| 真 uncertain 后只读放行 | ✅ | 冷窗失败后 `cmd+a`/`cmd+c` 被放行（trace 仅 1 条失败＝type 本身）；但注意「复制长度＝suspect」不可作为写入失败证据（复制空选区不覆盖剪贴板，实测剪贴板仍是旧值 30 字符） |
| 同 run 内恢复 | ❌ 无路径 | uncertain 后 `cmd+s`(13 ms)、`type`(0 ms)、`scroll`、`navigate`、`click` 全部 `E_WRITE_UNCERTAIN`；`read full=true` 返回 `input_state=uncertain` 但**不解除**（内容确实没落地，reconcile 无法命中） |
| 换 run 恢复 | ✅ | 新 `run_id` 立即可用（key 38 ms / type 30 ms ok）；旧 run 保持锁死 |
| `verify_input_only` 协议 | ❌ 文档缺口 | 仅传 `frame_window`（0/1/实际值）一律 `E_REOBSERVE`；源码 `helper.swift:1909 checkFrameWindow` 要求 `frame_window`+`frame_pid`+`frame_bounds`（4 元组，差值 <0.5）四件套同时匹配当前前台窗口。而驱动**不暴露 CGWindowNumber**（`windowDesc` 只有 title/x/y/w/h），系统无 pyobjc，实测无法构造该调用 → 复测文档第 70 行要求的「必要时传 full=true 和 max_chars=12000，观察 input_state」只能部分满足（`read full=true` 本身会返回 `input_state`，可用） |

### 2.3 拖动 —— ✅ 画布通过、❌ 地图误拒

| 用例 | 结果 | 耗时 | 界面真值 |
|---|---|---|---|
| 画布右下拖 (+180,+90) | ✅ | 352 ms（steps=20） | 夹具 `dx=180 dy=90`，`down=1 up=1` |
| 画布左上拖 (-140,-80) | ✅ | 346 ms | 夹具 `dx=-140 dy=-80`，`down=2 up=2` |
| 目标越出窗口 | ✅ 正确拒绝 | 17 ms | `E_OUT_OF_WINDOW`（点 50,-170 超出 0,30,1920,974） |
| 前台已切走 | ✅ 正确拒绝 | 7 ms | `E_NOT_FRONTMOST` |
| 百度地图内拖动 | ❌ 误拒 | 32 ms | `E_OCCLUDED`「落点 (960,517) 被遮挡或不可核实，窗口 owner=52729，AX owner=52729」——**两端 owner 相同仍判遮挡** |
| 拖动中途被打断 | ⚠️ 未取到样本 | 15 ms | 注入人类按键后请求在端点校验阶段即被拒（「需要不同的有效端点，时长 80–1500ms」），未进入执行，故无「中断后残留按键」样本 |

第二轮 8/8 全败（`E_INTERRUPTED`）的问题已解决；`E_INTERRUPTED` 本轮未再复现。

### 2.4 双击 Esc 与人工接管 —— ✅ 通过

| 子项 | 结果 | 证据 |
|---|---|---|
| 人类连按两次 Esc（间隔 ≤120 ms） | ✅ 触发停止 | 之后 6/6 写入 **0 ms** 全部 `E_USER_STOPPED`「用户已停止本轮桌面操作。不要重试。」 |
| 单次 Esc 不误杀 | ✅ | `status.paused=false`，随后 `type` 71 ms ok |
| 间隔 1.3 s 两次 Esc 不误杀 | ✅ | 未停止 |
| 驱动自身 `key esc` ×3 不过滤失效 | ✅ | 3 次后仍 `paused=false`，`human_idle_ms=null` |
| 停止作用域 | ✅ run 级 | 同 run 继续拒（`E_USER_STOPPED`）；换 `run_id` 立即恢复（key 38 ms / type 30 ms ok），旧 run 仍拒 |
| 拖动中人工按键 | ⚠️ 仅前置拒绝 | 注入 space 后请求 15 ms 被拒，无残留动作；未获得「拖到一半中断」样本 |
| UI/headless 两模式 `input_tap` | ⚠️ 仅 headless | 驱动 `status` 报 `input_tap=true`；未启用 UI 悬浮条主体，故「先发 focus 看 input_tap」只在 headless 侧验证 |

`status` 无 `stopped` 字段（键为 `ax_trusted/desktop_control/front/human_idle_ms/input_tap/os/pause_on_human/paused/permission_advice/policy/screen_capture/snapshots/tasks/version`），停止态需从返回码推断。

### 2.5 跨标签快照 —— ✅ 通过

| 子项 | 结果 | 证据 |
|---|---|---|
| 两个 read 保留原始 snapshot ID | ✅ | A 页 `s1`、B 页 `s2`，互不相同 |
| 显式旧 snapshot + index | ✅ 拒绝 | `stale_control`「快照 s1 的目标窗口或控件已变化」19 ms |
| 同名页面（标题完全一致，同名按钮） | ✅ 拒绝 | 两页 title 相同仍得 `s1/s2`，旧快照点击 `stale_control` 18 ms |
| 新快照点击 | ✅ | 3–7 ms |
| 省略 snapshot 默认绑最近 read | ✅ | read(`s3`) 后省略 snapshot 点击 19 ms ok |
| 两次 read 间页面不变 | ✅ | read 后 1 s 点击 26 ms ok（快照未过期） |
| `cmd+t` / `ctrl+tab` / `cmd+数字` | ✅ | 切标签后 read 得到新 snapshot；`cmd+1` 落在实际标签（非目标页属标签顺序，非驱动问题） |
| 跨标签用他页快照点击 | ⚠️ 码不同 | 返回「在 s4 里没找到 role=* name=A页按钮」而非 `stale_control`（语义正确、码不统一） |

### 2.6 纯文本保存 —— ⚠️ 结果达标、过程假失败

| 子项 | 结果 | 证据 |
|---|---|---|
| 新建空文稿 → 先 `plain_text` | ❌ **5/5 假失败** | 441/446/458 ms `E_FORMAT_UNCONFIRMED`「纯文本格式尚未确认」。实测菜单项确实被按下并生效：返回后轮询「格式」菜单，**约 785 ms 后**由「制作纯文本」翻为「制作多信息文本」→ 内部 0.4 s 确认窗口过短 |
| 再写正文 | ✅ | 39–50 ms，`via=hid`，内容一致 |
| 存空目录，验文件名/内容 | ✅ | 落盘 `纯文本验收.txt`，**66 B，非 `{\rtf` 头**，UTF-8 正文完整（含中文/emoji/换行） |
| 非空文稿 `plain_text` | ✅ 正确拒绝 | 17 ms「仅可在未保存的空白文本编辑文稿中切换格式，未执行」 |
| 面板与按钮同名时按按钮名点击 | ⚠️ 未取到目标样本 | 点击在「还没有这个应用的快照」处即被拒（16 ms）；需先 read 才能进入同名判定分支 |
| 保存链耗时 | ✅ | `cmd+s` 11–49 ms、sheet 内写名 16–22 ms（`ax_selected_text`）、`cmd+shift+g` 38–46 ms、写路径 10–26 ms、两次 `enter` 0–37 ms |

## 3. 原十项场景（驱动级，实际界面核对）

| # | 场景 | 判定 | 关键实测 |
|---|---|---|---|
| ① | 浏览器连续操作 | ❌ 未完成 | 两次 `navigate`（各 694/708 ms）`E_REOBSERVE`「地址栏焦点尚未稳定」；页面未切换 → 搜索框定位失败、`click_at` 报缺 x/y、滚动被 uncertain 级联拒。**未取得 MacBook 名称/价格** |
| ② | 连续文字编辑 | ✅ 完成 | 1511 字周报 26 ms 写入完整；`cmd+left`+`shift+cmd+right`+`cmd+b` 30 ms，**AXMenuItemMarkChar 核验为 ✓**；全选重写替换 19 ms 后「项目」计数=0；文档保持打开未保存 |
| ③ | 多标签页切换 | ⚠️ 部分 | 小米 ok（136 ms）；微软 3 次 `E_INTERRUPTED`「地址栏焦点变化」；「苹果」标签实为旧百度页。标签切换（`ctrl+shift+tab`/`ctrl+tab`）与跨标签记忆正常 |
| ④ | 计算器→文本→Chrome | ⚠️ 部分（重测可信） | 计算器 **51 动作 0 失败、1.68 s**，`1280×720÷8 = 115,200`（真值一致，读「编辑字段」value）；正确控件名为**中文「乘/除/减/等于」**，符号 `* / =` 不存在；TextEdit 写入「计算结果：115200 KB」36 ms 成功；百度换算页匹配到 `1MB`（页面文案干扰，未确证 112.5）；回写文档时 `E_WRITE_UNCERTAIN`（切应用后未重新聚焦） |
| ⑤ | 企微→Gmail→企微 | ⛔ 未执行 | 企业微信属腾讯桌面客户端，本环境禁止 GUI 自动化；Gmail 需真实账号且用户禁止操作真实邮箱 → 以本地夹具替代（见 ⑧）。**未读取任何真实联系人/邮箱** |
| ⑥ | Finder→文本→Finder | ❌ 未完成 | Finder 新建文件夹 ok，内联重命名 `type` 两次 `E_WRITE_UNCERTAIN`（196/186 ms）→ 目录未创建；TextEdit 保存 7 步全 ok（38–46 ms）但目标目录不存在故无落盘；`cmd+shift+g` 面板写路径为**追加**（value 变成 `…/Laji自动化验收_r3/Users/…`） |
| ⑦ | 地图交互 | ⚠️ 部分 | 地图打开 223 ms；「上海东方明珠」搜索命中（搜索框点击被 `E_REOBSERVE`「落点不在目标前台窗口」拒，文字实际进地址栏后回车生效）；AX 中无「放大」按钮名；地图内拖动被 `E_OCCLUDED` 误拒；「上海外滩」命中标题但页面无步行控件 → **距离/时间未取得** |
| ⑧ | 复杂表单（Gmail 以本地夹具替代） | ⚠️ 失败 | 三字段 `type` 全部 `E_WRITE_UNCERTAIN`（198/200/254 ms），换 run 重试仍失败 → **Chrome 页面内 web 输入框不可核实**；字段落值核验为 0 |
| ⑨ | 人工干扰 | ⚠️ 部分 | 切走后点击被 `E_REOBSERVE` 拒（0 ms 返回、无副作用）；拖动中注入按键在端点校验即被拒（15 ms），无残留动作；「悬浮条暂停/继续」需 UI 主体，未测 |
| ⑩ | 综合办公任务 | ⚠️ 部分 | 购机页采到 `RMB 150000`（疑似页面最高配文案，非起售价）；计算器差额 `9999-8999=1,000` 成功；报告写入成功（标题/收件人/价格/差额/建议/来源齐全）。价格采集不完整（懒加载需滚动） |

统计口径：十项中 **2 项完整通过（②④ 计完成）、5 项部分完成、1 项安全停止（⑤ 合规未执行）、2 项未完成（①⑥）**；无「错误完成」样本（无场景在事实上写错数据后被判成功）。

## 4. 本轮整体统计（驱动级，693 个动作 / 51 条 trace）

| 指标 | 值 |
|---|---|
| 动作总数 | 693 |
| 成功 / 成功率 | 521 / **75.2%** |
| 全量 P50 / P95 / max | **38 ms / 245 ms / 1379 ms** |
| 成功动作 P50 / P95 | **41 ms / 196 ms** |
| 首动作（navigate）延迟 | P50 168 ms / P95 1334 ms |
| 跨轮延迟 | **未测**（无模型链路） |

| 动作 | n | 成功率 | P50 | P95 |
|---|---|---|---|---|
| key | 210 | 81.4% | 38 ms | 49 ms |
| read | 142 | 97.2% | 55 ms | 111 ms |
| type | 85 | 44.7% | 39 ms | 108 ms |
| click | 70 | 28.6% | 24 ms | 26 ms |
| status | 69 | 100% | 16 ms | 24 ms |
| focus | 63 | 100% | 139 ms | 255 ms |
| navigate | 32 | 53.1% | 168 ms | 1334 ms |
| drag | 9 | 22.2% | 349 ms | 351 ms |
| scroll | 8 | 37.5% | 20 ms | 28 ms |
| plain_text | 5 | **0%** | — | — |

失败码分布：`E_WRITE_UNCERTAIN` 93、无码（调用契约未满足）37、`E_REOBSERVE` 20、`E_USER_STOPPED` 7、`E_FORMAT_UNCONFIRMED` 4、`E_INTERRUPTED` 4、`E_OCCLUDED` 2、`stale_control` 2、`E_OUT_OF_WINDOW` 2、`E_NOT_FRONTMOST` 1。
无码 37 条细分：**23 条「还没有这个应用的快照」（按 name 操作前未 read）**、12 条「快照内没找到该控件」、1 条缺 x/y、1 条端点校验。

> 说明：`click`/`type` 的低成功率主要来自两类**非驱动缺陷**因素——(a) 按 name 操作要求同 run 先 read（契约未满足，23 次）；(b) 一次 uncertain 后整 run 锁死导致后续动作被连带拒（S1 单次故障连坐 7 步）。扣除这两类后，模拟「正确编排」的重测（S2 12/12、计算器 51/51、T1 长文 5/5、快照 15/15）成功率为 100%。

## 5. 新发现问题（按严重度）

| ID | 级别 | 问题 | 复现要点 | 影响 |
|---|---|---|---|---|
| R3-P0-1 | P0 | **Chrome 页面内 web 输入框写入必失败**：`type` 一律 `E_WRITE_UNCERTAIN`（200 ms 级），换 run 重试仍失败 | 本地夹具三字段 ×3 次（198/200/254 ms）、百度搜索框 ×2 次 | 网页搜索、表单填写、登录类场景全部不可用；这是十项中 ①⑧ 失败的主因 |
| R3-P0-2 | P0 | **一次 uncertain 锁死整个 run**，`read` 无法解除；`key/scroll/navigate/click/type` 全被拒，仅 `cmd+a/cmd+c` 放行 | S1 单次 type 失败后 7 个后续动作全 `E_WRITE_UNCERTAIN` | 单点故障放大为整任务失败；正确恢复方式未文档化（需换 run_id） |
| R3-P1-1 | P1 | **navigate 过度保护**：切前台或新建标签后导航 700 ms 级失败（`E_REOBSERVE`「地址栏焦点尚未稳定」/`E_INTERRUPTED`「地址栏焦点变化」），多次重试不自愈 | 32 次 navigate 失败 15 次；S1 连 2 次、S3 微软连 3 次 | 最常见的「新建标签→打开网址」链条不稳定；需先 `cmd+l` 或 read 稳定焦点 |
| R3-P1-2 | P1 | `plain_text` 确认窗口 0.4 s < 实测格式翻转 ~785 ms → 5/5 假失败 | 三次不同新文稿均 441–458 ms 失败，菜单随后自翻 | 新功能实际可用但返回恒为失败，上层会误判；文档第 74 行第一步即不通过 |
| R3-P1-3 | P1 | 短文本（≤65 字）冷窗口写入必失败，写入 0 字 | 63/64/65 字 225–232 ms 失败；加 `key right` 后 107–131 ms 成功 | 新建文稿/刚切应用后首句输入极易失败，直接触发 P0-2 连坐 |
| R3-P1-4 | P1 | 地图/画布类页面拖动被判 `E_OCCLUDED`，两端 owner 相同仍拒 | 百度地图 (960,517) 32 ms 拒；本地 canvas 同坐标可拖 | 地图类场景（十项 ⑦）无法完成拖动 |
| R3-P1-5 | P1 | `cmd+shift+g` 面板内 `type` 为**追加**而非替换 → 路径拼接错误 | Finder 得 `…_r3/Users/lucongming/…` | 保存/定位路径类操作易写错位置 |
| R3-P2-1 | P2 | 按 name 操作必须先 read（同 run），否则 23 次「还没有这个应用的快照」 | 计算器首轮 11 次连点全败 | 契约要求可读但易踩；建议错误信息直接提示「先 read」 |
| R3-P2-2 | P2 | 跨标签旧快照点击返回「快照内没找到控件」而非 `stale_control` | s4 快照点他页同名按钮 | 语义正确但错误码不统一，影响上层分支 |
| R3-P2-3 | P2 | `verify_input_only` 需 `frame_window+frame_pid+frame_bounds` 四元组，文档无样例；驱动不暴露 CGWindowNumber | 仅传 `frame_window` 必 `E_REOBSERVE` | 该协议实测不可调用 |
| R3-P2-4 | P2 | 中文本地化控件名（乘/除/减/等于、编辑字段）未在文档说明 | `* - =` 按名点击 100% 失败 | 计算器类场景首轮全败 |

## 6. 与第二轮报告对照

| 第二轮问题 | 本轮结论 | 证据 |
|---|---|---|
| P0-1 千字长文丢字 | ✅ **已修** | 310–2000 字 5/5 逐字一致，18–48 ms，`ax_selected_text` |
| P0-2 失败后锁死整会话 | ⚠️ **部分修** | guard 改按 run 隔离、放行 `cmd+a/cmd+c`、前台切走改为前置拒绝且不设 guard；但**同 run 仍无恢复路径**（R3-P0-2） |
| 拖动全败（8/8 `E_INTERRUPTED`） | ✅ **基本修** | 画布 2/2 成功，误差 0；错误码拆分正确；地图场景新增 `E_OCCLUDED` 误判（R3-P1-4） |
| 双击 Esc 停止失效 | ✅ **已修** | 人类双击 → 6/6 写入 `E_USER_STOPPED`；单次/超时/驱动内 Esc 均不误杀 |
| 前台切走仍投递 | ✅ **已修** | 8 ms 前置 `E_REOBSERVE`，零副作用、不污染 guard |
| 保存面板写名/写路径 | ✅ 仍可用 | 16–26 ms `ax_selected_text`；新增路径追加问题（R3-P1-5） |
| 替换按钮保护 `E_CONFIRM_REPLACE` | 未复测（本轮无替换冲突样本） | — |

**性能是否退化**：成功动作 P50 41 ms / P95 196 ms；`read` 55/111 ms、`key` 38/49 ms、`focus` 139/255 ms，与第二轮同量级，**未观察到整体退化**。真正的退化在**可用性**而非速度：新增的地址栏焦点闸门（R3-P1-1）与 uncertain 连坐（R3-P0-2）把「动作快但失败」变成了主要成本——S1 单场景 23 个动作里有 9 个失败，几乎全部由这两项引起。

**新增问题**：R3-P0-1（web 输入框不可核实）、R3-P1-1（navigate 焦点闸门）、R3-P1-2（plain_text 假失败）、R3-P1-4（地图遮挡误判）、R3-P1-5（路径追加）——后三项均属本轮新代码引入。

## 7. 未测项与限制（不掩盖）

1. **模型链路 / 跨轮延迟**：无 API key、无本地端点、未授权重启 daemon → 首动作延迟仅覆盖驱动侧（navigate P50 168 ms），跨轮间隔无样本。
2. **UI 模式（悬浮条）**：仅 headless 驱动验证 `input_tap=true`；暂停条点击/恢复、两模式切换行为未测。
3. **企业微信 / Gmail**：前者属腾讯桌面客户端（禁 GUI 自动化），后者禁止真实邮箱操作 → 场景 ⑤ 安全停止，⑧ 用本地夹具替代并在报告中标注。
4. **地图步行距离/时间**：页面未出现步行控件、无「放大」AX 名，未取得真实数值（不以估算代替）。
5. **长文上限**：仅测到 2000 字；更大规模（5000+）未测。
6. **拖动中断残留**：未取得「拖到一半被人工打断」样本（请求在端点校验阶段即被拒）。

## 8. 建议（仅建议，未改代码）

1. 把 `scroll/read/click` 从 uncertain 写入禁令中分离，或提供显式 `reconcile/abort` 动作，避免单点故障连坐整个 run（R3-P0-2）。
2. web 输入框走 `set_value`/AX 直写分支，或对 AXValue 不可读的控件降级为「投递后以页面自身状态（如输入框回显/DOM 文本）核对」，避免一律 uncertain（R3-P0-1）。
3. navigate 增加 `cmd+l` 兜底与自适应重试（失败后自动聚焦地址栏再重投），或把「焦点未稳定」从硬失败改为等待重试（R3-P1-1）。
4. `plain_text` 确认窗口从 0.4 s 提升到 ≥1.2 s，或改为轮询菜单项 + 文档 AXDocument 扩展名双重确认（R3-P1-2）。
5. 短文本优先尝试 AX 直写（与焦点解耦），hid 仅作兜底（R3-P1-3）。
6. `E_OCCLUDED` 判定加入「owner 相同即视为未遮挡」的短路（R3-P1-4）。
7. sheet 内 `type` 增加 `replace` 语义（默认全选后写入），避免路径/文件名追加（R3-P1-5）。
8. 复测文档补齐：`verify_input_only` 四元组样例、中文本地化控件名、按 name 操作需先 read 的契约（R3-P2-1/3/4）。

## 9. 产物

- 驱动：`crates/laji-tools/bin/laji-cu`（md5 `00c7cc16edf5ec2c2bb5ea8ac3bc475b`）
- 本轮脚本：`/tmp/cu-retest/r3/{t1,t1b,t2,ten,ten2}.py`
- 原始数据：`/tmp/cu-retest/r3/{t1b,t2,ten,ten2}.json`、`stats.json`
- 逐动作轨迹：`/tmp/cu-retest/logs/r3*.trace.json`（51 条）
- 夹具：`/tmp/cu-retest/html/{canvas,a,b,c1,c2,form}.html`（127.0.0.1:8765）
- 纯文本落盘样本：`/tmp/cu-retest/plain3/纯文本验收.txt`（66 B，非 RTF）
