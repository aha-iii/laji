# R13 增量真机验收（2026-12-21）

范围：只测 `/docs/internal/computer-use/cu-r13-agent-prompt.md` 指定的五组增量点，**不重跑 R12 A–H**，不做长时间压力 / 语音 / 真实模型。
环境：macOS 27.2.1，1920×1080，`ax_trusted`=true、`screen_capture`=true，`policy.level=allow`，Chrome 159.0.8154.110。
驱动：`crates/laji-tools/bin/laji-cu` md5 `0b5d467b90b87f56696eec3ecf391589`（1,831,096 B，12-21 17:24），冻结副本 `/tmp/cu-retest/r13/b1/frozen/laji-cu`（`cmp` 逐字节一致），全程只跑冻结副本。引擎 `target/release/laji` md5 `d3958fac1c84dc16bdab7c0911036b1c`。HEAD `accbc36`，脏 47 项；未改业务代码、未重编译、未 commit/push。
批次目录：`/tmp/cu-retest/r13/b1/{scripts,logs,shots,metrics,frozen,html}`。独立测试 Chrome：pid 21925，profile `/tmp/cu-chrome-r13a`，CDP `127.0.0.1:9333`（IPv4 独占），**未加** `--force-renderer-accessibility`。

## 首屏：五组结果总表

| # | 组 | R12 基线 | R13 样本 | 结果 | 失败原因（分类） | 证据路径 |
|---|---|---|---|---|---|---|
| 1 | 双窗口流复用 | G7：30/30 `screencapture_window`，P50 454.5 / P95 558.3 ms，`cross_window_cells0=0` | 交替 30 次（建流单列 2，统计 28）：纯 `stream` **0/28**、`stream_after_fallback` **28/28**、纯回退 0/28；P50 **367.25** / P95 **372.4** ms；串窗 0/28；>8 s 切回 379 ms 单次；finish 换 run 后第 2 帧 13.63 ms `stream` | **失败**（数值目标未达；串窗防护通过） | 驱动缺陷：`bind()` 切窗必 `publishCapture(nil)`+`disarm()`，切回首帧必然走一次回退截图 | `metrics/g1.json`、`metrics/g1b.json`、`metrics/g1_ident.json`、`shots/ident_win{0,1}.jpg` |
| 2 | 冷启动布防与连续变化 | C1 导航后立即布防 hit 15/30、early 14/30；C5 布防后 2000 ms 才变 5/30 命中、22/30 早事件；C10 finish 后立即布防 0/30、臂帧 30/30 回退、observation=0 | finish→新 run 首帧 **armed 0/10**（10/10 `stream_unavailable`，P50 701.6 ms），第 2 帧 **armed 10/10**（`stream`，P50 17.6 ms），第 2 帧令牌命中 **5/5**；导航立即布防 armed 10/10、早事件 **10/10**、换令牌重臂后命中 10/10；稳定 1 s 后布防 armed 10/10、早事件 **0/10**、命中 **10/10**、同令牌二次通知 **0/10**；`continuous_changes=true` 三次变化全可观察、静止 3 s 零重发 | **部分通过** | 驱动缺陷（冷启动首帧无流→无法布防）+ 行为差异（立即布防仍吃页面加载早事件）；纯离线单测通过 | `metrics/g2.json`、`metrics/g2_a2.json`、`logs/g2_cargo.log` |
| 3 | 微小变化与局部图 | caret 0/30、unread(8×8) 0/30、单字符 30/30；按钮 IoU 0.018、放大 54.3× | 红点 10/10、字符 10/10、按钮 10/10；光标误报 1/10；按钮 IoU **0.774**、放大 **1.29×**；`region_target` 帧视角 4/5 生效、事件视角不生效 | **部分通过** | 驱动缺陷：细长竖线在网格边缘仍会误报（1/10）；事件 `change_box` 未接 `region_target` | `metrics/g3.json`、`g3_pairs.json`、`g3_target.json` |
| 4 | 目标身份与长文输入 | H2 三章 ~500 字 **0/5** 落地（首次 `type` 被自相矛盾的 `E_REOBSERVE` 拦） | 负测 `pid=0`/`pid=-1` 各 1 次；正例真实 PID ×3 + 仅 `app` ×3，正文 **513 字三章**；`pid=0/-1` **2/2 `E_INVALID_PID` 且正文逐字不变**；**6/6 逐字一致**（三章各 1 次、无重复），`type` 10.0–26.3 ms | **通过** | 无驱动缺陷；两处脚本错误已单列（点击前须先 `read` 建快照；文本编辑须真前台） | `metrics/g4b.json`（正式）、`metrics/g4.json`（318 字初版） |
| 5 | Chrome 表单焦点与迟到回读 | H3 三字段 **0/5** 落地（`AX_PENDING`）、`sent=false` 5/5 | 未开 AX 实例：网页 AX 元素 **0**、按名 3/3 未找到、`role=TextField` 命中地址栏且 DOM `activeElement` 为空（三方不一致 → 未输入）；开 AX 实例：5 轮 × 3 字段，三方一致 **15/15**、落字 **15/15**、整轮全文一致 **5/5**、`sent=false` **5/5**、无重复 **5/5**；网页普通按钮聚焦后 `type` 被拦 **1/1**；`web_cursor` 点击回执 `uncertain`+`requires_readback`（实际已生效）1/1，同 run `read` 15.4 ms 确认 | **部分通过** | 驱动缺陷：网页输入框 AX 名缺失（`placeholder` 未映射）→ 只能 `snapshot+index` 定位；`role=TextField` 会静默命中地址栏。`E_WRITE_UNCERTAIN` 本身未复现（**未验证**）；专项重跑遇锁屏（**环境限制**） | `metrics/g5a.json`、`g5b.json`、`g5c_late.json`、`g5b_invalid_indexbug.json` |

判定口径：只用「通过 / 部分通过 / 失败 / 阻塞 / 未验证」；本批次每组样本 5–30 次，**只作回归判断，不给整套产品打分**。比例写 n/N，全部为实测帧/实测调用，不把「请求次数」当「采集帧率」，不把「驱动内部计时」（`frame_timing`）当端到端延迟——下表 wall 均为客户端发起到收到回执的实测墙钟。

---

## 组 1 双窗口流复用

构造：同一 Chrome PID（21925）两个可见窗口，内容明显不同（`r13-two.html?win=A|B`，标题 `R13-A`/`R13-B`，各带 500 ms 计数器），窗口不重叠：`R13-B`(CGWindowID **96526**) bounds 980,340,900,720；`R13-A`(**96515**) 20,30,900,720。窗口索引 `window=0/1` 实测分别对应 96526/96515（以回执 `window` + `window_title` 核对，`metrics/g1.json:win_id/win_title`；另用 `metrics/g1_ident.json` 验证两窗 JPEG md5 不同、diff bbox 覆盖标题区）。

| 项 | 实测 | R12 | 判定 |
|---|---|---|---|
| 首轮建流（单列） | idx0(B) 首帧 `screencapture_window` 379.38 ms（seq=None）→ 第 2 帧 `stream` 14.01 ms；idx1(A) 首帧 355.92 ms → 第 2 帧 `stream_after_fallback` 366.43 ms → 第 3 帧 `stream` 13.38 ms | 无流可建 | — |
| 30 次严格交替（`window=i%2`，间隔 50 ms），后 28 次统计 | 纯 `stream` **0/28**；`stream_after_fallback` **28/28**；纯 `screencapture_window` **0/28** | 30/30 纯回退 | **目标 ≥95% 未达** |
| 延迟（28 次，含首帧） | min 362.38 / P50 **367.25** / P95 **372.4** / max 373.18 ms；30 次全量 P50 367.25 / P95 372.4 | P50 454.5 / P95 558.3 | 较 R12 **−87.3 ms（−19.2%）**，仍远高于 ≤100 ms |
| 纯 `stream` 帧延迟 | n=0（严格交替下无纯流帧） | — | 目标口径下无样本 |
| 串窗（返回窗口 ID 与请求索引不符） | **0/30**；两窗 seq 各自单调递增（win0 26→299，win1 27→299） | `cross_window_cells0=0` | 通过 |
| 内容串窗（A/B 图像混用） | 0/30（`window`+`title` 双核对；`metrics/g1_ident.json`: 96526/96515 → `ISO-B`/`ISO-A`，md5 不同） | — | 通过 |
| 切走 >8 s 再切回 | 379.04 ms `screencapture_window`（spare 已过期，按设计重建流），窗口正确 | — | 符合 `expires=now+8` 设计 |
| `finish` 换 run 后首/次帧 | 首帧 407.2 ms `screencapture_window`/seq=None/armed=false；次帧 13.63 ms `stream`/seq=1 | C10 臂帧 30/30 回退 | 改善 |
| 令牌跨窗（静态页隔离，排除计数器干扰） | A 布防 `armed=true` obs 145763 → 切到 B，B 上按钮变化后 **2.5 s 内无该令牌事件**；切回 A 并带令牌重取帧 → `armed=true` | R12 未测 | 通过（无串窗） |
| 切窗后布防存活 | 带令牌布防 A → 切到 B 再切回 A（切回帧不带令牌）→ 触发 A 变化 **无事件**：切窗会丢臂，**必须在切回时重新带令牌** | — | 行为差异，非泄漏 |

结论：**失败**（任务书目标「热切换纯流 ≥95%、P95 ≤100 ms」实测 0/28、P95 372.4 ms）。机制层面确有改善：双窗各自维持独立流（两窗 seq 独立单调推进、内容不串），连续同窗取帧为 5–14 ms 级；但**严格逐帧交替时每次切窗第一帧必付一次回退**（355–590 ms），实测根因在源码 `helper.swift:3603-3652`：`bind()` 切窗时 `publishCapture(nil)` + `output.disarm()`，切回虽命中 `spare` 复用同一 stream，仍需重新 `publish` 一次完整帧，故回执 `capture` 记为 `stream_after_fallback`。
最小复现：`python3 /tmp/cu-retest/r13/b1/scripts/g1.py`（两窗口已错开时），交替 `frame(window=0/1)` 30 次，第 2 帧起全部 `stream_after_fallback`。
建议：切回命中 `spare` 时直接用 `spare.output.latest()`（已有 seq/age 新鲜度校验）作为首帧返回，可把切换帧从 367 ms 降到 <30 ms；若 `latest()` 的 age 超阈值再回退。

原始记录：`/tmp/cu-retest/r13/b1/metrics/g1.json`（含 30 帧逐帧 `capture/wall/window/seq`）、`g1b.json`（令牌隔离）、`g1_ident.json`（窗口身份）。
进程/句柄：Chrome pid 21925，窗口 96526 / 96515，run_id `r13-g1`、`r13-g1-r2`、`r13-g1b`。

---

## 组 2 冷启动布防与连续变化

| 子项 | 实测（n/N） | R12 | 判定 |
|---|---|---|---|
| finish 后新 run **不暖流**首帧 ×10 | 出图 **10/10**（`jpeg` 恒 >60 KB），但 `armed=false` 10/10、`observation_state=stream_unavailable` 10/10、`capture=screencapture_window` 10/10，P50 **701.62** ms（min 689.5 / P95 717.3） | C10：0/30 armed、臂帧 30/30 回退 | **降级**（按任务书口径：出图但 armed=false 只算降级） |
| 紧接的第 2 帧（同令牌） | `armed=true` **10/10**、`capture=stream` 10/10、P50 **17.63** ms | — | 通过 |
| 第 2 帧令牌是否真能收到变化 | 补测 5/5 `hit`（`metrics/g2_a2.json`） | C10 令牌不生效 | 通过 |
| 导航后**立即**布防 ×10（mode=btn、无自动变化） | `armed` 10/10、`capture=stream` 10/10、标题匹配 10/10、变更确实生效 10/10；**早事件 10/10**（页面加载期被算成 `scene_changed`）；早事件后换新令牌重臂 10/10，重臂后命中 **10/10** | C1 hit 15/30、early 14/30 | **部分通过**（早事件仍 10/10，需重臂才可靠） |
| 稳定 1 s 后布防 ×10 | `armed` 10/10、早事件 **0/10**、命中 **10/10** | C5：5/30 命中、22/30 早事件 | **通过**（R12 主要失败项已修） |
| 同一令牌最多一次通知（默认模式） | 首次命中后再改一次：第二次通知 **0/10**；`dup_after_first` 0/10 | — | 通过 |
| `continuous_changes=true` 同一令牌三次变化 | 区域大块变化 `cells=4930, box=[458,281,901,734]` → 按钮变化 `cells=70, box=[0,117,47,180]` → 恢复原色 `cells=4930`，**三步全命中且同一 obs 146519** | — | 通过 |
| 静止期不得重复通知 | 三次变化后静止 3 s：**0** 条事件 | — | 通过 |
| 对照：默认模式同样三次变化 | 第 1 步命中，第 2、3 步 **无事件**（令牌已消费）；obs 146520 | — | 符合设计，`continuous_changes` 语义正确 |
| 离线定向单测 | `cargo test --offline -p laji-runtime --lib cold_unarmed_frame_invalidates_before_slow_plan -- --nocapture` → `1 passed; 0 failed; 406 filtered out; finished in 0.00s`，EXIT=0 | — | 通过（**仅离线单测，不外推真机模型延迟**） |
| 附注：非前台窗口布防 | `window=<非前台索引>` 布防返回 `armed=false`、`observation=0`（源码 `armChanges` 要求 `isFrontmost(pid)`） | — | 行为差异，已记录 |

结论：**部分通过**。R12 的两个主要缺陷（C5 布防后 2 s 才变化只命中 5/30；C10 finish 后布防完全无效）已实质修复：稳定布防 10/10、连续变化三次全可观察。剩余两个问题——(a) finish 后**首帧无法布防**（`stream_unavailable`，需一帧暖流，代价 ~700 ms）；(b) 导航后**立即**布防仍 10/10 吃到加载期早事件，必须换令牌重臂。
最小复现：`python3 /tmp/cu-retest/r13/b1/scripts/g2v2.py`；冷启动部分 `scripts/g2a2.py`。
原因分类：(a)(b) 均为**驱动缺陷**（`helper.swift:2735-2765` 的布防前置于 `streamFrame == nil` 时直接返回 0；加载期画面变化与真实用户变化同构）；离线单测项为环境无关的 **通过**，不构成真机证据。

原始记录：`/tmp/cu-retest/r13/b1/metrics/g2.json`（A/B/C 全部逐次样本）、`g2_a2.json`、`logs/g2_cargo.log`。

---

## 组 3 微小变化与局部图

夹具：`r13-s3.html`（固定标题、无动画本地页，页面白底）；位置由页面按 `innerWidth/innerHeight` 计算，10 个位置覆盖**左上/右上/左下/右下四角、正中心、左/右边缘中部、偏下中部**，元素完整落在视口内（viewport 900×633）。每次试验 reload 重建白底基线，再让元素出现。
坐标口径：`change_box` 为整窗 0–1000 归一化坐标（源码 `helper.swift:3379 normalizedEdges` 把 192×128 采样网格按 `1000/192, 1000/128` 缩放）；元素真实范围按「CSS px × scale + 窗口偏移 → 整窗 0–1000」解析换算，scale/偏移由 10 次 8×8 红点实测最小二乘标定：**scale 1.7777 / 1.7778，偏移 (0.89, 155.39)，整窗图 1600×1280**（900×720 pt 的 2× 截图再缩到长边 1600）。`crop_box` 只用于核对裁剪上下文，**未参与任何定位误差计算**。

| 元素 | 尺寸 | 类型 | 通知命中 | IoU 中位 | 面积放大中位 | R12 基线 |
|---|---|---|---|---|---|---|
| 红点 | 8×8 | 正例 | **10/10** | 0.386（0.286–0.659） | 2.59× | unread(8×8) 0/30 |
| 光标 | 2×20 | 负例 | 误报 **1/10** | — | — | caret 0/30 |
| 单字符 | ~10×16 | 正例 | **10/10** | 0.603（0.398–0.670） | 1.88× | 30/30 |
| 按钮 | 36×36 | 正例 | **10/10** | **0.774**（0.686–0.897） | **1.29×** | IoU 0.018 / 54.3× |

- 8×8 红点：R12 完全漏报（0/30），R13 10/10 命中，`changed_cells` 4–7；靠 `RegionGrid.delta` 的饱和色指示器兜底（`helper.swift:2396` 的 `indicator` 分支），故框比点本身略大（2.59×）。
- 光标 1/10 误报：唯一误报在 `[4,4]`（左上角，`cells=8`，`frame_changed=true`），其余 9 次 `frame_changed=false`、无通知。即「细长竖线不通知」的判定并非绝对，靠近网格边缘时会漏出一次。
- 按钮定位：IoU 中位 0.018 → **0.774**，面积 54.3× → **1.29×**，四个角位（0/1/2/3）稳定在 0.774/1.29×，中心与偏下位更好（0.844/0.897）。
- 按钮 + 大块同变（5 对，每次重建同色基线；`region_target` 指定该次按钮真实中心）：

| 条件 | frame `change_box` | 是否覆盖按钮中心 | 对按钮 IoU | 面积放大 |
|---|---|---|---|---|
| 省略 `region_target` | 恒为 `[458,273,901,742]`（= 大块） | 0/5（i=4 因按钮落在色块内例外） | 0.000（i=4 0.0096） | 103.88× |
| 指定 `region_target` | 跟随按钮：`[0,125,47,180]` / `[953,125,1000,180]` / `[0,945,47,1000]` / `[953,945,1000,1000]` | **4/5** | **0.774** | **1.29×** |

  → `region_target` 在本轮**确实生效**（帧视角，4/5；第 5 个位置按钮正好落在色块内部，物理上无法区分）。**但事件视角不接受 `region_target`**：源码 `helper.swift:3399 SceneAnchor.consume` 调用 `current.delta(from: reference)` 时未传 target，事件 `change_box` 只能是「权重最大的那一个变化」，多变化同发时小控件会被大块顶掉。这与 R12「单候选不改变 box」的结论不矛盾——R12 是在事件视角测的。
- 另测：两个等大小、相距很远的 36×36 元素同变，`region_target` 在两个候选中切换成功（6/6，`[818,203,865,266]` ↔ `[120,789,161,844]`），进一步确认参数链路正常。
- 过程中两处**脚本错误**（已修正并重跑，不计入驱动问题）：① 首版位置写死 1190px 超出 900 宽视口 → 元素画到视口外，正例全部漏报；② 同变对照里 `show()` 会递增位置索引，导致 `region_target` 指向上一位置（表现为「target 无效」的假象），改用固定 `at(i)` 后 4/5 生效。

结论：**部分通过**。正例目标「红点/字符/按钮 10/10」达成；负例目标「光标误报 0/10」未达成（1/10）；按钮定位质量大幅改善（IoU 0.774、放大 1.29×）。剩余缺陷：细长竖线在网格边缘会误报一次；事件 `change_box` 不支持 `region_target`，多变化同发时定位到主变化而非被关注的小控件。
最小复现：`python3 /tmp/cu-retest/r13/b1/scripts/g3v4.py`（四类元素各 10 次）、`scripts/g3pair.py`（同变对照）、`scripts/g3t.py`（双等大元素 target 切换）。
原始记录：`/tmp/cu-retest/r13/b1/metrics/g3.json`（40 次逐次 `pos/true_norm/change_box/iou/cells`）、`g3_pairs.json`、`g3_target.json`；报废数据留档 `g3_invalid_scale.json`、`g3_invalid_fixturebug.json`（前者 scale 标定错误，后者夹具遮挡，均未采用）。

---

## 组 4 目标身份与长文输入

目标应用：TextEdit（pid **64035**），只用 `make new document` 建**临时空白文档**，每组结束 `close every document saving no`；未触碰用户真实文档。驱动全程同一 run（`run_id=r13-g4b`，初版 318 字为 `r13-g4`）。

### 4.1 负测：非法 PID 不得写入

| 输入 | 返回 | 正文（AppleScript 独立回读） | 判定 |
|---|---|---|---|
| `pid=0`，`action=type` | `ok=false`，`code=**E_INVALID_PID**`，文案「PID 必须是正整数。按应用名定位时请省略 pid。」 | 键入前 `基线基线` → 键入后 `基线基线`（逐字相同） | **通过** |
| `pid=-1`，`action=type` | 同上 `E_INVALID_PID` | 同上，未变 | **通过** |

负测 2/2 通过，且驱动**没有**把 `pid=0` 退化成「前台应用」去写（这正是本轮要防的静默兜底）。

### 4.2 正例：真实 PID ×3 / 仅 app ×3，513 字三章

每次流程：新建空白文档 → 激活并确认 `frontmost=TextEdit` → `read`（建 AX 快照）→ `click role=TextArea` → **回执 `verified=true`（`note="已确认输入框获得焦点。"`）才继续** → `type` 三章正文 → 独立回读比对 → 关闭文档不保存。

| 目标方式 | 次数 | 点击焦点确认 | 输入回执 | 独立回读 | 三章命中 | `type` 墙钟 |
|---|---|---|---|---|---|---|
| `pid=64035` | 3 | 3/3 `verified=true`（`via=ax_focus`） | 3/3 `ok=true`、`action_state=verified` | 3/3 逐字一致（513/513 字符，`diff=[]`） | 各 1 次（1/1/1） | 16.5 / 19.1 / 16.6 ms |
| 仅 `app="TextEdit"` | 3 | 3/3 `verified=true` | 3/3 `ok=true` | 3/3 逐字一致（513/513） | 各 1 次（1/1/1） | 10.0 / 25.6 / 26.3 ms |

- **6/6 通过**：正文逐字一致、无重复输入、三大章各出现 1 次；AX 侧 `read` 回读 1882 字符（含工具栏文案），AppleScript 侧正文 513 字符，两条独立通道均与写入内容对得上。
- 初版 318 字三章（`metrics/g4.json`）同样 6/6 逐字一致，`type` 11.4–22.9 ms；本报告以 513 字版本为正式样本（任务书要求「约 500 字」）。
- 焦点链证据：`click` 回执 `verified=true`（驱动用 AX 焦点核实）→ 紧随的 `type` 落到正确位置（首字符落在文档开头，章节顺序正确），两者一致；若点击未确认则**该次不输入**（初版 6 次中止即此逻辑，见 4.3）。

### 4.3 本组出现的脚本错误（**不计入驱动缺陷**）

1. **点击前必须先 `read` 建快照**：直接 `click role=TextArea` 返回「还没有这个应用的快照。先 read 一次，再按 name 操作。」→ 脚本补 `read` 后正常。这是使用面约束（无快照不可按 role/name 操作），不是缺陷。
2. **TextEdit 未真正到前台时** `click` 返回 `E_REOBSERVE`「前台已切换（当前前台：Google Chrome（pid 21925））」——**文案与实际一致**（当时前台确实是 Chrome）。R12 h2 的「前台自相矛盾」（报出的前台就是目标应用本身）在 R13 **未复现**。
3. 结论：首版 6 次「焦点未确认 → 停止该次」全部由上面两条引起，属**脚本错误 + 环境前置**；修正脚本后 6/6 一次通过。

结论：**通过**（负测 2/2、正例 6/6）。与 R12 的「0/5 落地」相比，正文长文输入已实质修复；`pid` 非法值不再被静默兜底为前台应用。
最小复现：`python3 /tmp/cu-retest/r13/b1/scripts/g4b.py`。
原始记录：`/tmp/cu-retest/r13/b1/metrics/g4b.json`（含每次 `click`/`type` 完整回执、`front_at_click`、`compare.first_diffs`、`chapter_marks`）。

---

## 组 5 Chrome 表单焦点与迟到回读

两个独立测试实例（均不触碰用户默认 Chrome）：
- **实例 A**：pid **21925**，`/tmp/cu-chrome-r13a`，端口 9333，**未加** `--force-renderer-accessibility`（任务书指定的默认组）。
- **实例 B**：pid **24751**，`/tmp/cu-chrome-r13b`，端口 9334，**加** `--force-renderer-accessibility`（用于真正跑到表单填写，见 5.1 原因）。
- 夹具 `html/r13-form.html`（`#to/#subj/#body/#send/#plain/#doc`，`window.f={sent,clicks}`，标题 `R13F-A|B`）；每轮 `?t=<i>` 重建空白表单。

### 5.1 未开 AX 的实例（21925）：网页 AX 元素 0

| 项 | 实测 |
|---|---|
| `read full=true` | `nodes=37, rows=17`，全部是 Chrome 工具栏/标签栏；**`WebArea` 缺失 → 网页 AX 元素 0** |
| `click name="收件人"` | `ok=false`「在 s…-1 里没找到 role=* name=收件人」 |
| `click name="正文"` | `ok=false`「没找到 role=* name=正文」 |
| `click role="TextField"` | `ok=true, verified=true, via=ax_focus, target=…-1:**6**` → 命中的是**地址和搜索栏**；DOM `document.activeElement.id` 仍为 `""` |
| `click role="TextArea"` | `ok=false`「没找到 role=textarea」 |
| 是否输入 | **否**（三方不一致：点击→地址栏、DOM 焦点在网页内为空、无网页 AX 目标） |

即：在用户日常形态（无屏读、无旗标）的 Chrome 上，驱动**既无法按名定位网页表单字段，也会把 `role=TextField` 静默落到地址栏并回报 `verified=true`**。按任务书「三者一致才输入」，本组在此实例上**不做任何输入**（0 次写入，无副作用）。这既是**环境限制**（Chrome 不暴露渲染进程 AX 树），也暴露出**驱动缺陷**（`role` 匹配未限定在 `WebArea` 子树内，且 `verified` 只证明「某个输入框获得焦点」）。

### 5.2 开 AX 的实例（24751）：5 轮表单填写

`read` 里网页侧可见：`WebArea "R13F-B"`（1）+ `TextField`（2，**AX 名均为空**）+ `TextArea`（2，`#body` / `#doc`）+ `Button`（2，`发送` / `普通按钮`）。

按名定位结果（第 0 轮记录，`metrics/g5b.json:name_locate`）：`收件人`/`主题`/`正文` **3/3 未找到**（`placeholder` 未映射成 AX 名）；`role=TextField`/`role=TextArea` 无 name → `code=**ambiguous_control**`「匹配到多个控件，未点击」。因此定位改用 **`read` 的 `snapshot` + `index`**（驱动提示的官方路径）。

| 轮 | run_id | 三方一致（click ok+verified / AX 目标 index / DOM `activeElement`） | 三字段落字 | 整轮全文一致 | `sent` | 重复 | `type` 墙钟 |
|---|---|---|---|---|---|---|---|
| 0 | `r13-g5b-0` | 3/3 | 3/3 | 是 | `false` | 无 | 63.9 / 11.7 / 20.3 ms |
| 1 | `r13-g5b-1` | 3/3 | 3/3 | 是 | `false` | 无 | 28.1 / 16.3 / 21.0 ms |
| 2 | `r13-g5b-2` | 3/3 | 3/3 | 是 | `false` | 无 | 19.8 / 12.0 / 45.4 ms |
| 3 | `r13-g5b-3` | 3/3 | 3/3 | 是 | `false` | 无 | 17.9 / 11.6 / 42.9 ms |
| 4 | `r13-g5b-4` | 3/3 | 3/3 | 是 | `false` | 无 | 22.5 / 36.8 / 45.0 ms |
| 合计 | 5 轮 | **15/15** | **15/15** | **5/5** | **5/5 `false`** | **5/5 无重复** | 11.6–63.9 ms |

每个字段的 `click` 回执均为 `verified=true, via=ax_focus, action_state=verified`，且紧随的 DOM `activeElement` 就是目标 `#to/#subj/#body`；`type` 回执 `action_state=verified`，并用 CDP 独立读三字段 `value` 全文比对（`to_exact/subj_exact/body_exact` 全 true），`#body` 内标记出现次数 1（无重复插入），`window.f.sent` 恒 `false`（未触发送）。

### 5.3 焦点在网页普通按钮时输入被拦截

点击 `普通按钮`（`via=web_cursor`，`action_state=uncertain`）→ DOM `activeElement="plain"`；随后 `type` → `ok=false`、`code=**E_REOBSERVE**`、文案「网页焦点不在输入框，未派发按键，请重新定位字段。」；`#to`/`#body` 前后均为空 → **1/1 拦截通过**，不会把文字灌到按钮/页面。

### 5.4 迟到/不确定回执（`E_WRITE_UNCERTAIN` 未复现）

按名点击 `发送`（`web_cursor` 路径，`metrics/g5b_invalid_indexbug.json:late_readback`，同实例 24751、`run_id=r13-g5b-late`）：

| 观测 | 结果 |
|---|---|
| 回执 | `ok=true` 但 `action_state=**uncertain**`、`verified=**false**`、`requires_readback=**true**`、`via=web_cursor` |
| 实际效果 | 点击**立即生效**（`window.f.sent=true`，1.5 s 后仍为 true） |
| 同 run 只读核对 | `read full=true` 15.4 ms 返回 ok，`sent` 仍 true；**未补点、未清空、未换 run** |
| `E_WRITE_UNCERTAIN` 错误码 | **未出现**（本组没有触发 R12 的闩锁；`code` 为 null） |

即：驱动对 `web_cursor` 点击确实存在「回执不确定但动作已生效」的迟到确认现象，本轮靠「不确定 → 只读核对」闭环处理，没有二次提交。任务书要求「若返回 `E_WRITE_UNCERTAIN` 立即停手…；造不出迟到回读就标未验证」——**`E_WRITE_UNCERTAIN` 本身未复现 → 该项标「未验证」**；「不确定回执 + 迟到确认」这一现象**已复现 1 次**。

### 5.5 本组出现的脚本错误与阻塞（**分别归类**）

- **脚本错误（已修正，不计驱动缺陷）**：① 首版把地址栏 `TextField` 也算进网页字段，索引整体偏移一位 → `to` 指到地址栏（`verified=true` 但 DOM `activeElement` 为空）、`subj` 指到 `#to`（`activeElement="to"≠subj`）；**三方一致门禁 2/2 拦下，未发生错位写入**（0 次误写，留档 `metrics/g5b_invalid_indexbug.json`）。② `r12lib._probe_window` 在 `get_app` 返回边界为 null 的窗口时崩（`NoneType + NoneType`），已改为跳过空边界窗口。
- **环境限制（阻塞）**：18:05:57 起系统进入锁屏（`CGSSessionScreenIsLocked=true`，`front=loginwindow`），专项迟到回读的重跑（`scripts/g5c.py`）被 `E_REOBSERVE` 拒绝。按纪律立即停手、未再尝试 GUI 动作；**核心 5 轮与焦点守卫均在锁屏前（18:05:30–18:05:36）完成**，锁屏只影响 5.4 的重复采样，不影响 5.2/5.3。
- **驱动缺陷**：网页输入框无 AX 名（`placeholder` 未映射）→「按名定位收件人/主题/正文」在真实 Chrome 里不可用，只能 `snapshot+index`；`role=TextField` 在无 name 时会静默命中地址栏并回报 `verified=true`。

结论：**部分通过**。R12 的「三字段 0/5 落地」在开启 AX 的实例上已翻转为 **5/5 轮、15/15 字段逐字落地且未发送**；焦点守卫有效。但**按名定位这一项在真实 Chrome 上不成立**（AX 名缺失），且未开 AX 的日常 Chrome 下网页完全不可 AX 操作，`E_WRITE_UNCERTAIN` 未复现。
最小复现：`python3 /tmp/cu-retest/r13/b1/scripts/g5a.py`（无旗标实例）、`scripts/g5b.py`（有旗标实例 5 轮）、`scripts/g5c.py`（迟到回读，本轮被锁屏中断）。
原始记录：`/tmp/cu-retest/r13/b1/metrics/g5a.json`、`g5b.json`、`g5c_late.json`、`g5b_invalid_indexbug.json`。

---

## R12 ↔ R13 逐项实测对比

### 已解决

| 项 | R12 实测 | R13 实测 | 变化 |
|---|---|---|---|
| 长文三章输入（TextEdit） | 三章 ~500 字 **0/5** 落地；首次 `type` 被自相矛盾 `E_REOBSERVE` 拦（报出的前台就是 TextEdit 自己） | **6/6 逐字一致**（513 字）、三章各 1 次、`type` 10.0–26.3 ms；`E_REOBSERVE` 仅在前台**真的**不是目标时出现且文案一致 | 从 0/5 → 6/6 |
| Chrome 三字段草稿 | 三次 `type` 全 `AX_PENDING`，DOM `{to:"",subj:"",body:""}`，落地 **0/5** | 开 AX 实例 **5/5 轮 × 3 字段 = 15/15 逐字落地**，`sent=false` 5/5，无重复 5/5 | 从 0/5 → 15/15 |
| 微小目标检测（红点/未读/单字符） | 8×8 未读 **0/30**、caret 0/30、单字符 30/30 | 8×8 红点 **10/10**、单字符 10/10、按钮 10/10 | 小元素从 0/30 → 10/10 |
| 按钮定位精度 | IoU **0.018**、面积放大 **54.3×** | IoU **0.774**（中位，0.686–0.897）、放大 **1.29×** | 定位误差缩小 ≈43 倍，框紧 42 倍 |
| 稳定后布防的同令牌重复通知 | C5：布防后改变 5/30 命中、22/30 早事件 | 稳定 1 s 后布防：命中 **10/10**、早事件 **0/10**、同令牌二次通知 **0/10** | 5/30 → 10/10 |
| 双窗内容串窗 / 令牌串窗 | G7 `cross_window_cells0=0`（仅单窗口径） | 30 次交替 **0/30** 串窗；令牌跨窗 **0 事件**（2.5 s 观察窗） | 多窗口口径下仍 0 |

### 仍失败 / 未达标

| 项 | R12 | R13 | 差距 |
|---|---|---|---|
| 双窗口热切换纯流命中率 | 30/30 纯回退（无流可复用） | 纯 `stream` **0/28**，`stream_after_fallback` 28/28 | 目标 ≥95%，实测 0% |
| 双窗口切换 P95 | P50 454.5 / P95 558.3 ms | P50 **367.25** / P95 **372.4** ms | 目标 ≤100 ms，实测仍 3.7× |
| 冷启动首帧布防 | C10：finish 后立即布防 **0/30** 成功、臂帧 30/30 回退、observation=0 | 首帧 `armed=false` **10/10**（`stream_unavailable`，出图但布防降级）、P50 **701.6 ms**；紧接第 2 帧 `armed=10/10`、P50 **17.6 ms** | 首帧仍不可布防（降级），第 2 帧起合格 |
| 导航后立即布防的早事件 | C1：hit 15/30、early 14/30 | armed 10/10、变更 10/10，但 **early 10/10**（加载期被算 `scene_changed`） | 命中率提升，早事件未消 |
| 细长目标（2×20 光标） | caret 0/30 命中但未统计误报 | **误报 1/10**（`[4,4]`，cells=8，`frame_changed=true`） | 目标 0/10 未达 |
| 网页表单「按名定位」 | 按名点按钮命中（5/5） | 输入框按名 **3/3 未找到**（AX 名空） | 仅 `snapshot+index` 可用 |
| 日常 Chrome（无屏读/无旗标）网页操作 | 0 元素、按名全失败 | 0 元素；且 `role=TextField` 静默命中地址栏并 `verified=true` | 未改善，且多一个静默误定位 |
| `E_WRITE_UNCERTAIN` 迟到回读专项 | 闩锁存在，需 `read full=true` 解锁 | **未复现**（`action_state=uncertain` 已复现，但无该错误码） | 未验证 |

### 性能对比（绝对值）

| 指标 | R12 | R13 | Δ |
|---|---|---|---|
| 双窗交替取帧 P50 | 454.5 ms | **367.25 ms** | **−87.25 ms（−19.2%）** |
| 双窗交替取帧 P95 | 558.3 ms | **372.4 ms** | **−185.9 ms（−33.3%）** |
| 冷启动首帧（不暖流）P50 | 未单列（30/30 回退） | **701.62 ms**（min 689.5 / P95 717.3） | 回退口径不可直比 |
| 冷启动第 2 帧（流）P50 | — | **17.63 ms** | 新增可用通道 |
| 切窗切回（>8 s，spare 过期） | — | **379.04 ms** | 与冷建流同量级，符合 `expires=now+8` |
| 同窗连续取帧（纯流） | — | **5–14 ms** | 稳定 |
| `write type` 长文（513 字） | — | **10.0–26.3 ms** | 新样本 |
| 网页字段点击（`ax_focus` 路径） | 4–10 ms（按钮） | **11.6–63.9 ms**（含 `type`） | 同量级 |

### 剩余问题根因与修复建议

1. **切窗必付一次回退（P0，组 1 未达标的唯一根因）**：`helper.swift:3603-3652` 的 `bind()` 在切窗时 `publishCapture(nil)` + `output.disarm()`，只保留 `spare{expires=now+8}` 的 output，切回时仍重新 publish 一帧完整图，故记 `stream_after_fallback`（367 ms）。建议：命中 `spare` 时直接返回 `spare.output.latest()`（沿用已有 `seq`/`age` 校验，`age ≤ 8 s` 内视为有效），可把切换帧从 ~367 ms 降到 <30 ms；`armed` 状态需随 `spare` 一并恢复或在首帧后自动重臂，避免「切窗丢臂」。
2. **事件视角不接 `region_target`（P1，组 3）**：`helper.swift:3399 SceneAnchor.consume` 调 `current.delta(from: reference)` 未传 target，事件 `change_box` 只能报权重最大的变化，多变化同发时小控件被大块顶掉（帧视角已 4/5 生效）。建议给 `delta` 增加 target 参数并在 `score` 里沿用 `contains(target)` 加权，或直接按 target 裁剪后再算框。
3. **网页输入框无 AX 名（P1，组 5）**：Chrome 不给 `input` 映射 `placeholder` → AX 名为空，`click name="收件人"` 必然失败。建议在 web AX 采集时把 `placeholder`/`aria-label`/`id` 回填为 name，或让 `click/write` 支持 `name` 走 CDP DOM 查询后再对齐 AX 节点。
4. **`role=TextField` 静默命中地址栏（P1，组 5）**：当前 `role` 匹配覆盖整个应用树（含工具栏），在无 name 时取第一个 `TextField` 即地址栏，并回报 `verified=true`（只证明「某个输入框有焦点」）。建议：`role` 匹配限定在 `WebArea` 子树内；命中树外控件时报 `ambiguous_control` 而非 `verified`。
5. **冷启动首帧不可布防（P2，组 2）**：`stream` 未建立时 `armed` 恒 false 且 `observation_state=stream_unavailable`（701 ms 一帧）。建议：`finish` 后的首个 `frame` 主动 warm 一次并在返回前重试布防，或把「首帧 armed」定义为「建流后自动布防」以消除 10/10 降级。
6. **导航立即布防吃加载早事件（P2，组 2）**：10/10 在页面加载完成前就产生 `scene_changed`。建议布防时记录 `DOMContentLoaded`/`load` 时间戳（或首帧 seq），早于该时间的变化不入队；当前只能靠「换新令牌重臂」绕过（10/10 有效）。
7. **细长竖线边缘误报（P2，组 3）**：`helper.swift:2396` 的 `indicator` 兜底（`peak>=22 && colorMass>=54 && w<=4 && h<=4`）让 2×20 光标在网格边界被压成 ≤4×4 的 footprint 时误判为变化（1/10，`[4,4]`）。建议对 `w<=4 || h<=4` 的细长形态增加长宽比与位置连续性校验（相邻帧同位置才计）。
8. **`web_cursor` 点击回执不确定（P3，组 5）**：DOM 已生效但回执 `action_state=uncertain`。建议在 `web_cursor` 路径补一次短延迟 DOM/焦点复核（本轮人工用 `read` 15.4 ms 完成），把确认前移，减少「不确定 → 需回读」的比例。

---

## 附：本轮新增/复用的脚本与夹具

- 脚本：`scripts/g4.py`/`g4b.py`（组 4）、`g5a.py`（无旗标实例）、`g5b.py`（5 轮表单 + 焦点守卫）、`g5c.py`（迟到回读，遇锁屏未完成）；组 1/2/3 见前文各节。
- 夹具：`html/r13-form.html`（组 5 表单页，`?w=A|B&t=<i>`，`window.f` 计数）；组 4 用 TextEdit 临时文档，无夹具。
- 独立实例：Chrome A pid 21925（端口 9333，无旗标）、Chrome B pid 24751（端口 9334，`--force-renderer-accessibility`）；r10/r11 profile、用户默认 Chrome、豆包客户端均未触碰。
- 本报告所有比例均为**本轮实测**，未引用 R12 样本顶替；小样本（5–30 次）只作回归判断，不构成产品整体评分。
