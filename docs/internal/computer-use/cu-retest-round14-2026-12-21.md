# R14 增量真机验收（2026-12-21）

范围：只跑 `docs/internal/computer-use/cu-r14-agent-prompt.md` 的四组增量点；**不重跑**长文输入、完整草稿、内存压力、模型端到端等 R12/R13 已通过项。对照 `docs/internal/computer-use/cu-retest-round13-2026-12-21.md`。

**版本门**：驱动 `crates/laji-tools/bin/laji-cu` md5 **`8ccf400ab6abb53e5be48a2683de1a88`**，1,834,552 B，12-21 19:39；引擎 `target/release/laji` md5 **`3e764580b95c381b87e0804e82353af8`**（19:40）；HEAD **`accbc36`**，脏 50 项；无 cargo/rustc 在跑。驱动已冻结到 `/tmp/cu-retest/r14/b1/frozen/laji-cu`（`cmp` 逐字节一致 → IDENTICAL:YES，md5 同源），**全程只跑冻结副本**；未改业务代码、未重编译、未 commit/push。
**自检（冻结副本）**：`--self-test headless_queue` → `{"ok":true,"self_test":"headless_queue"}`，EXIT=0；`--self-test control` → `ok:true`，129 项 checks 全 true（含本轮相关项 `warm_first_frame`/`navigation_url`/`event_region_target`/`region_scene`/`web_placeholder`/`web_dom_id`/`web_field_allowed`/`toolbar_role_rejected`/`ambiguous_rejected`/`caret_2x20`）。日志 `logs/selftest_headless_queue.log`、`logs/selftest_control.log`。
**环境**：macOS 27.2.1，1920×1080，`ax_trusted`/`screen_capture` 均 true，`CGSSessionScreenIsLocked` 不存在（全程未锁屏）。
**独立测试实例**：Chrome 159.0.8154.110，`--user-data-dir=/tmp/cu-chrome-r14a`，pid **35106**，CDP `127.0.0.1:9335`（IPv4 独占），**未加** `--force-renderer-accessibility`；组 4 对照组用 `/tmp/cu-chrome-r14b`，端口 9336，**带**该旗标。R13 的两个测试实例（21925/24751）已按指示关闭，确认无其他脚本在使用。
**批次目录**：`/tmp/cu-retest/r14/b1/{scripts,logs,shots,metrics,frozen,html}`；R13 的 `scripts/`、`html/` 已复制到 `scripts/ref_r13/`、`html/ref_r13/` **仅作参考**，全部脚本按 R14 路径/端口/PID 重写，未直接运行旧脚本。

## 首屏：四组结果总表

| # | 组 | R13 基线 | R14 实测 n/N | P50 / P95 | 判定 | 证据路径 |
|---|---|---|---|---|---|---|
| 1 | 双窗口切换 | 纯 `stream` **0/28**、P50 367.25 / P95 372.4 ms、串窗 0 | 热交替 **30/30 纯 `stream`**（R13 可比 28/28）；串窗 **0/30**（驱动窗口 ID + 独立 CGWindowList + 帧内色带三通道全对） | **10.96 / 13.75 ms**（热 30 帧墙钟） | **通过** | `metrics/g1.json`、`g1_fresh.json`、`shots/g1_*.jpg`、`shots/g1_desktop.png` |
| 2 | 首帧布防与导航时序 | 首帧 armed **0/10**、10/10 `stream_unavailable`、P50 701.62 ms；导航后立即布防早事件 **10/10** | A：首帧 armed **10/10**、令牌对应 **10/10**、收到事件 **10/10**、早事件 **0/10**；B：原参数/`navigation:true` 各 10 次，armed **10/10 & 10/10**、早事件 **0/10 & 0/10**、真实命中 **10/10 & 10/10**、漏报 **0 & 0** | A 首帧墙钟 **265.31 / 290.97 ms**；B 原参数 **260.85 / 281.79**、`navigation:true` **316.97 / 330.8**；通知延迟 p50 53.6–55.95 ms | **通过**（`navigation:true` 无早事件收益且 +56 ms 需单列） | `metrics/g2.json` |
| 3 | 事件目标与光标 | 事件 `change_box` 不吃 `region_target`（取帧 4/5 生效）；2×20 光标误报 1/10 | 双目标：事件选中指定目标 **10/10**、取帧选中 **10/10**、`crop_box` 与预期一致 **10/10**；光标误报 **0/20**；红点 **5/5**、单字符 **5/5** | 不适用（IoU 红点 P50 0.39 / 字符 P50 0.50） | **通过** | `metrics/g3.json` |
| 4 | Chrome 默认网页树 | 无旗标实例网页 AX 元素 **0**、按名 3/3 未找到、`role=TextField` 命中地址栏 | 默认实例 `web_ax_nodes/fields` **0/0（3/3，首读与 300 ms 后读相同）**、按名点击 **0/9**、`activeElement` 从不进网页；只传 `role=TextField` **3/3 拒绝**（不再落地址栏）；带旗标对照 7 nodes/5 fields、按名 **9/9** 单列 | read 墙钟 13.0/16.4 ms（延迟不构成瓶颈） | **失败**（默认树缺失；`role=TextField` 反地址栏子项通过） | `metrics/g4.json`、`logs/g4_trees.txt` |

判定只用「通过 / 失败 / 未验证 / 环境阻塞」。样本 5–30 次，只作回归判断，不给整套产品打分；所有延迟均为**客户端发起到收到回执的实测墙钟**，不使用 `delta_ms` 当通知延迟。

---

## 组 1 双窗口切换

构造：Chrome A（pid **35106**）两个可见窗口，内容明显不同且带 500 ms 动态计数器：`r14-two.html?win=A`（红色带 `#ff2d2d` + `AAAA`）、`?win=B`（蓝色带 `#2d6bff` + `BBBB`）。窗口不重叠，独立 `winlist`（CGWindowListCopyWindowInfo）枚举到的真实窗口：

| window 索引 | CGWindowID | 页面 | bounds |
|---|---|---|---|
| 0 | **97645** | R14-B | 980,60,900×720 |
| 1 | **97634** | R14-A | 20,30,900×720 |

参数：同 PID、同 run（`r14-g1`），`frame` + `regional=true` + `max_edge=1600`，**不传 `observe_changes`**，交替间隔 50 ms。身份判定用**三通道交叉**，不用标题/索引单判：

1. 驱动回执 `data.window`（CGWindowID）；
2. `scripts/winlist`（独立 `CGWindowListCopyWindowInfo`，按 pid 过滤 layer 0）；
3. 帧内像素色带（整窗 JPEG 在相对矩形 `[0.10,0.42,0.90,0.52]` 的平均 RGB，与标题无关）：参考色 `B=[77.4,123.1,253.4]`、`A=[253.4,76.5,77.4]`，最近邻分类。

### 1.1 每窗首次建流（单列）

| 顺序 | 帧 | capture | 墙钟 | seq | age_ms | 像素归属 | OS 窗口 |
|---|---|---|---|---|---|---|---|
| 1 | win0 第 1 帧 | `stream_after_fallback` | **337.57 ms** | 3 | — | B ✅ | 97645 ✅ |
| 2 | win0 第 2 帧 | `stream` | **10.24 ms** | 11 | 21 | B ✅ | 97645 ✅ |
| 3 | win1 第 1 帧 | `stream` | **139.69 ms** | 1 | — | A ✅ | 97634 ✅ |

建流样本 3 帧：纯回退 0、`stream_after_fallback` 1、凭 `stream` 建流 2（win1 首次即 `stream`，说明两个窗口的流各自独立存在，win0 只是先付了一次 fallback）。

### 1.2 交替 30 次（热样本，不进建流帧）

| 指标 | 实测 |
|---|---|
| 纯 `stream` | **30/30（100%）**；R13 可比口径（去掉前 2 帧）**28/28** |
| `stream_after_fallback` | **0/30** |
| 纯 `screencapture_window` | **0/30** |
| 串窗（任一通道不符） | **0/30**；驱动窗口 ID 30/30、OS 窗口存在 30/30、像素归属 30/30 |
| 墙钟延迟（30 帧） | min 9.26 / **P50 10.96** / **P95 13.75** / max 13.9 / mean 11.1 ms |
| 帧新鲜度 | age_ms 21–58（中位 38.5），两窗 `seq` 各自严格单调（win0 / win1 均 true） |
| 图像新鲜度（补充 6 对） | 同窗间隔 750 ms 的两帧 JPEG md5 **6/6 不同**，`seq` 递增（如 win0 21→39、win1 19→36），计数器跳动帧 `changed=true` |

对比 R13：纯流 **0/28 → 30/30**；P50 **367.25 → 10.96 ms（−356.29 ms，−97.0%）**；P95 **372.4 → 13.75 ms（−358.65 ms，−96.3%）**；串窗仍 **0**。任务书目标「热切换纯流 ≥95%、P95 ≤100 ms、串窗 0 次」**三项全部达成**。

### 1.3 不发命令等 9 s 再切回（备用流到期恢复，单列）

| 帧 | capture | 墙钟 | seq | age_ms | 串窗 |
|---|---|---|---|---|---|
| 静默 9 s 后 win0 第 1 帧 | `stream` | **144.8 ms** | **1**（重建） | 19 | 0 |
| 同批 win1 第 1 帧 | `stream` | 12.88 ms | 296（延续） | 44 | 0 |
| win0 第 2 帧 | `stream` | 11.61 ms | 13 | 34 | 0 |
| win1 第 2 帧 | `stream` | 14.41 ms | 308 | 54 | 0 |

备用流到期后能自动恢复（win0 `seq` 归 1 说明 stream 被重建，代价 144.8 ms），且**没有退化成 `screencapture_window`**；恢复后首帧 age 19 ms，非旧图。

结论：**通过**。三个数值目标全部达成，三通道身份核对无串窗，9 s 到期恢复可用。

最小复现：`python3 /tmp/cu-retest/r14/b1/scripts/g1.py`（两窗口须不重叠；`window=0` 为前台窗口 97645）。

---

## 组 2 首帧布防与导航时序

夹具 `r14-sig.html`（**无自动变化**，只有 `window.g.paint(color)`/`g.big(color)` 两个显式触发），单窗口 win0(97645)。令牌每次布防新取正整数，事件按 `observation==token` 分流，接收时间用读取线程的墙钟。

### 2.1 finish → 新 run → 首帧带 `observe_changes`（不预热、不补第二帧）

| i | capture | armed | observation_state | 首帧墙钟 | 令牌对应 | 收到事件 | 早事件 | 真实命中 | 通知延迟 |
|---|---|---|---|---|---|---|---|---|---|
| 0 | stream | true | armed | 268.57 | ✅ | ✅ | 0 | 1 | 47.9 ms |
| 1 | stream | true | armed | 287.03 | ✅ | ✅ | 0 | 1 | 42.2 ms |
| 2 | stream | true | armed | 276.78 | ✅ | ✅ | 0 | 1 | 59.3 ms |
| 3 | stream | true | armed | 255.94 | ✅ | ✅ | 0 | 1 | 54.8 ms |
| 4 | stream | true | armed | 263.55 | ✅ | ✅ | 0 | 1 | 50.0 ms |
| 5 | stream | true | armed | 258.03 | ✅ | ✅ | 0 | 1 | 62.2 ms |
| 6 | stream | true | armed | 266.00 | ✅ | ✅ | 0 | 1 | 71.8 ms |
| 7 | stream | true | armed | 264.62 | ✅ | ✅ | 0 | 1 | 52.4 ms |
| 8 | stream | true | armed | 264.59 | ✅ | ✅ | 0 | 1 | 59.2 ms |
| 9 | stream | true | armed | 294.19 | ✅ | ✅ | 0 | 1 | 47.0 ms |

汇总：**armed 10/10、令牌对应 10/10、通知 10/10、首帧合格 10/10、早事件 0/10**；首帧 capture **`stream` 10/10**（无 `screencapture_window`、无 `stream_unavailable`）；首帧墙钟 min 255.94 / **P50 265.31** / **P95 290.97** / max 294.19 ms；通知延迟 min 42.2 / **P50 53.6** / **P95 67.48** / max 71.8 ms；首帧 `age_ms` 32–41（新鲜帧，非旧图）；`seq` 每 rep 从 2 起，说明 run 边界重置正常。**无失败样本，因此没有第二帧诊断样本**（任务书只要求失败时另记）。

对比 R13：首帧 armed **0/10 → 10/10**；首帧 P50 **701.62 → 265.31 ms（−436.31 ms，−62.2%）**；R13 的 `stream_unavailable` 10/10 已消失。

### 2.2 同窗导航后立即取帧：原参数 vs `navigation:true`（10 对交替）

每次先 CDP 导航到 `r14-sig.html?t=…`（`nav_ms` 10.7–13.3 ms，readyState=complete 后立刻发 frame），`finish` + 新 run，帧带新令牌；**首帧响应后**再等满 2.0 s 才由页面触发真实按钮变化。

| 组 | n | armed | 早事件 | 真实命中 | 漏报 | 首帧墙钟 min/P50/P95/max | 通知延迟 P50/P95 | capture |
|---|---|---|---|---|---|---|---|---|
| 原参数 | 10 | **10/10** | **0/10**（0 条） | **10/10** | **0** | 250.44 / **260.85** / 281.79 / 285.93 | 55.95 / 67.28 | `stream` 10/10 |
| `navigation:true` | 10 | **10/10** | **0/10**（0 条） | **10/10** | **0** | 305.59 / **316.97** / 330.8 / 332.22 | 54.7 / 70.89 | `stream` 10/10 |

- 早事件定义：`scene_changed` 且 `observation==token` 且接收时刻早于页面变化时刻。两组各 0 条。
- 两组 20 次全部在 2 s 后的真实变化上命中，无一条靠「重新布防」补救（本轮一次重布防都没做）。
- `navigation:true` 相对原参数：首帧墙钟 **+56.12 ms（+21.5%）**，早事件与命中无差异，通知延迟 −1.25 ms（噪声级）。
- 对比 R13「导航后立即布防：早事件 10/10」→ R14 **0/10**；但代价是首帧墙钟从 R13 的 265 ms 量级抬到 260.85（原参数，几乎持平）/ 316.97（`navigation:true`）——注意这两组是**导航后**取帧，R13 同场景样本是 367 ms 级（`stream_after_fallback`），故仍是改善。
- 首帧 `seq`：原参数恒 2、`navigation:true` 恒 3，`age_ms` 29–44 → 均为新帧；未出现「合法页面渲染变化被当成目标变化」的误报，也未出现旧帧冒充。

结论：**通过**。首帧布防 10/10 且事件对应令牌 10/10、早事件 0/10；导航后两种参数都能在 2 s 后的真实变化上 10/10 命中，`navigation:true` 未带来早事件收益且首帧慢 56 ms（作为独立观察项列出，不据此改判）。

最小复现：`python3 /tmp/cu-retest/r14/b1/scripts/g2.py`（A 段即「finish→新 run→首帧」，B 段即导航对照）。

---

## 组 3 事件目标与光标

夹具 `r14-s3.html`（复制自 R13 `r13-s3.html`，只改路径与标题），`?win=A&mode=btn|caret|char|dot`；`m.two()` 造双目标：`#el` 36×36 紫 `#8a2be2`（12% / 76%）、`#el2` 36×36 青 `#2a6666`（82% / 10%），`m.hide()`/`m.on()`/`m.off()` 控状态。**每轮从 `m.hide()` 的同一静态态开始，A/B 在同一帧一起出现**，不存在只变一个目标的样本。

坐标换算（本轮实测标定）：窗口 900×720 pt → 整窗图 1600×1280；`nx = css_x/900*1000`，`ny = (css_y+88.4)/720*1000`（88.4 为用单元素实测框反推的垂直偏移）。单元素标定：CSS(300,200) 36×36 → 实测 `change_box=[333,398,375,453]`，公式值 `[333.3,400.6,373.3,450.6]`，两者相差 ≤2.6 归一化单位且为**外扩**（元素框实测比真实框外扩约 3–4 单位/侧），无平移错位。

字段语义（本轮确认，影响取证方式）：`frame` **只有带 `observe_changes` 令牌时**才计算 `change_box`/`crop_box`/`changed`；不带令牌一律 `change_box=[]`、`changed=false`、`changed_cells=-1`。`scene_changed` 事件形如 `{"scope":"region","changed_cells":56,"observation":<tok>,"delta_ms":91,"baseline_seq":2,"seq":4,"change_box":[…]}`；`crop_box` = `change_box` 外扩 (±80, ±90) 后 clamp 0–1000。

**先记一处脚本错误（非驱动缺陷）**：`region_target` 在源码 `helper.swift:2732` 的解析是 `(args["region_target"] as? [Double])` 且 `guard values.count == 2, values.allSatisfy{ (0...1000).contains($0) }` —— 它要的是**一个归一化点 (x, y)**，不是 4 元框。首轮脚本按 R13 习惯传了 4 元框（如 `[820,210.7,860,260.7]`），被 `flatMap` 静默丢弃成 `nil`，于是"A 目标 / B 目标 / 无目标"三组结果完全相同（都报 A），**这是脚本错误，不是驱动不接参数**。改为传目标中心点后重跑，结果见 3.1。

### 3.1 双目标（每组 5 次；事件与取帧**分别**核，不用取帧代替事件）

| 组 | `region_target`（点） | n | 事件 `change_box` | 事件选中 | 取帧 `change_box` | 取帧选中 | `crop_box` 与理论值一致 |
|---|---|---|---|---|---|---|---|
| A 目标 | `[840.0, 235.7]`（A 中心） | 5 | `[818,203,865,266]` | **A 5/5** | `[818,203,865,266]` | **A 5/5** | 5/5（`[737,113,945,356]`，IoU 0.9952） |
| B 目标 | `[140.0, 815.9]`（B 中心） | 5 | `[120,789,161,844]` | **B 5/5** | `[120,789,161,844]` | **B 5/5** | 5/5（`[39,699,242,934]`，IoU 0.9901） |
| 无目标 | 不传 | 5 | `[818,203,865,266]` | A 5/5 | `[818,203,865,266]` | A 5/5 | 5/5（同上） |

- 两组目标各自 5 次全部命中**指定**目标，且**事件视角与取帧视角一致**：`region_target` 在 R14 对事件（`armChanges(...,target:)`，`helper.swift:2800`）与取帧（`sample.delta(...,target:regionTarget)`，`helper.swift:2740`）**都生效**。R13 记录的"事件 `change_box` 不吃 `region_target`"已不成立。
- 无目标组的确定性选择：两个目标同帧同尺寸，未传目标时稳定选 A（`[818,…]`）5/5，`changed_cells=125`（两处变化都计数），说明"无目标"走的是同一套 delta 桶，只是没有目标做加权/裁剪——属于本次实测行为，不作缺陷判定。
- 取帧框与理论 `crop_box` 逐次一致（5/5 + 5/5），说明 `crop_box` 由**最终选中的** `change_box` 派生，不是由请求参数派生。

### 3.2 光标误报复测（2×20）

位置：css `x∈{2,3,4,5,6} × y∈{3,4,5,6}` 共 20 点（每点 1 次），换算后覆盖 R13 误报框 `[5,127,7,155]` 邻域——最近的两个样本为 `[4.4,126.9,6.7,154.7]`（x=4,y=3）与 `[2.2,128.3,4.4,156.1]`（x=2,y=4）。

| 指标 | 实测 |
|---|---|
| 布防成功 | **20/20**（每点都 armed 到真实令牌） |
| 收到 `scene_changed` | **0** |
| 取帧 `changed=true` | **0** |
| 误报率 | **0/20**（R13 为 1/10） |

### 3.3 防过滤过度（小目标仍要能报）

| 目标 | n | 命中 | 漏报 | IoU min/P50/P95/max | 位置覆盖 |
|---|---|---|---|---|---|
| 8×8 红点 | 5 | **5/5** | 0 | 0.26 / **0.39** / 0.39 / 0.40 | (2,3)、(820,2)、(3,590)、(430,300)、(4,4) |
| 单字符 | 5 | **5/5** | 0 | 0.38 / **0.50** / 0.60 / 0.61 | 同上 |

IoU 偏低源于 `change_box` 固定外扩（小目标被外扩稀释），不是漏检或偏移：四个位置分别位于左上角、右上角、左侧中下、中部，命中率全满，说明过滤阈值没有把 8 像素目标和单字符切掉。

结论：**通过**。`region_target` 对事件与取帧均 10/10 生效（点参数），`crop_box` 与选中框 10/10 一致；光标在 R13 误报区 0/20 误报，同时红点/单字符 5/5 不漏。

最小复现：`python3 /tmp/cu-retest/r14/b1/scripts/g3.py`（`region_target` 必须传 **2 元素** 0–1000 点；传 4 元框会被静默忽略）。

---

## 组 4 Chrome 默认网页树与字段定位

两个独立实例并行（互不复用 profile）：

| 实例 | profile | pid | CDP | 旗标 | 窗口 |
|---|---|---|---|---|---|
| 默认（被测） | `/tmp/cu-chrome-r14a` | **35106** | 9335 | **无** `--force-renderer-accessibility` | 97645，980,60，900×720 |
| 对照（单列） | `/tmp/cu-chrome-r14b` | **35800** | 9336 | **带** 该旗标 | 97738，980,40，900×720 |

夹具 `r14-form.html`：`#to`(placeholder 收件人)、`#subj`(主题)、`#body`(textarea 正文)、`#send`(发送)、`#plain`(普通按钮)、`#doc`(contenteditable)、**仅 HTML id 的 `#idonly`**；`window.f` 记录 `sent/clicks/t/win`。每个 rep 用 `?w=&t=` 换 URL 强制新文档，**每次动作前先 `read` 更新快照**。

### 4.1 默认实例（无旗标）——3 次重复

| rep | 首次 `read` nodes/fields/hint | 300 ms 后 `read` nodes/fields | `read` 墙钟（首次/二次） | 控件树 |
|---|---|---|---|---|
| 0 | **0 / 0** / `此快照未读到网页控件。请重新读取或用当前窗口画面定位，勿把地址栏当网页输入框。` | **0 / 0** | 13.02 / 19.77 ms | 15 行，全为 Chrome 外壳 |
| 1 | **0 / 0** / 同上 | **0 / 0** | 14.23 / 12.76 ms | 同上 |
| 2 | **0 / 0** / 同上 | **0 / 0** | 16.36 / 14.04 ms | 同上 |

控件树 3/3 只到 `[2] 返回 … [6] TextField "地址和搜索栏" value="…/r14-form.html?w=A&t=d0" … [13] 新标签页`，**没有 WebArea，也没有任何网页控件**（收件人/主题/正文/发送/idonly 全部不可见）。首读与 300 ms 后读**完全相同**，说明不是"AX 树未就绪"的时序问题。

按 `name` 点击（**不传 index**，每动作前更新快照）：

| 目标 | 成功 | 错误 | `verified` | 页面 `activeElement`（前→后） | 期望 |
|---|---|---|---|---|---|
| 收件人 | **0/3** | `没找到 role=* name=收件人。先 read 看当前界面。` | `null` | `""` → `""` | `to` |
| 主题 | **0/3** | 同上（name=主题） | `null` | `""` → `""` | `subj` |
| 正文 | **0/3** | 同上（name=正文） | `null` | `""` → `""` | `body` |

只传 `role=TextField`（不给 name、不给 index）：**3/3 拒绝**，`code=ambiguous_control`、`err=没有可唯一定位的网页输入框。工具栏需明确名称或快照编号，未操作。`、`target=null`，页面 `activeElement` 保持 `""` —— **没有落到地址栏**（R13 此项命中地址栏且 `activeElement` 为空，属静默误点；R14 改为显式拒绝）。

`#idonly`（仅 HTML id，无 placeholder/aria-label/name）：DOM 中 `offsetParent=true`（确实渲染），但默认树的 `idonly` 出现次数 **0/3** → 默认模式连"存在一个输入框"都感知不到，谈不上 id 是否暴露。

### 4.2 对照实例（带旗标）——3 次重复，单列

| rep | 首次 `read` nodes/fields/hint | 300 ms 后 `read` | `read` 墙钟（首次/二次） |
|---|---|---|---|
| 0 | **7 / 5** / `None` | 7 / 5 | 22.50 / 27.02 ms |
| 1 | **7 / 5** / `None` | 7 / 5 | 15.60 / 13.36 ms |
| 2 | **7 / 5** / `None` | 7 / 5 | 18.77 / 16.56 ms |

控件树（3/3 一致）：`[10] WebArea "R14F-B"`、`[11] TextField "收件人"`、`[12] TextField "主题"`、`[13] TextArea "正文"`、`[14] Button "发送"`、`[15] Button "普通按钮"`、`[16] TextArea "doc"`、`[17] TextField "idonly"`。

| 目标 | 成功 | `verified` | `via` | `activeElement`（前→后） |
|---|---|---|---|---|
| 收件人 | **3/3** | `true` | `ax_focus` | `""`/`to` → `to` |
| 主题 | **3/3** | `true` | `ax_focus` | `to` → `subj` |
| 正文 | **3/3** | `true` | `ax_focus` | `subj` → `body` |

只传 `role=TextField`：**3/3 拒绝**（`ambiguous_control`，"匹配到多个控件，未点击"），候选为 收件人/主题/idonly 三个，未选地址栏。

`#idonly`：以 `TextField "idonly"` 出现在 AX 树 → **当元素没有 placeholder/aria-label 时，HTML `id` 会被用作可访问名**（仅在 AX 树可用的前提下成立；默认模式因整棵网页树缺失而无法验证）。

### 4.3 判定

默认实例（生产默认形态）**失败**：`web_ax_nodes=0`、`web_ax_fields=0`（3/3，首读与 300 ms 后读无差异），按名定位 **0/9**，`activeElement` 从不进入网页，控件树里只有 Chrome 外壳。按任务书要求**保留失败结论**；带旗标对照组的 7/5 与 9/9 只作对照，**不替代**默认组结论。

唯一改善子项（单列，判"通过"）：只传 `role=TextField` 时由 R13 的"命中地址栏"变为 **3/3 显式拒绝**（`ambiguous_control`，`target=null`，`activeElement` 不变），两种实例表现一致。

附带结论：本轮 12 次 `read`（两组各 3 rep × 首读+二读）墙钟 12.76–27.02 ms，默认组与对照组无系统差异，故失败原因是 **AX 网页树未暴露**，不是读取超时或未就绪。

最小复现：`python3 /tmp/cu-retest/r14/b1/scripts/g4.py`（默认 35106/9335 与对照 35800/9336 两个实例需同时在线；每 rep 用新 `?t=` 重载文档）。

---

## 清理

只结束了本轮自启的进程与临时 profile：常驻驱动退出（每组 `S.close()`），测试 Chrome 35106(`/tmp/cu-chrome-r14a`)、35800(`/tmp/cu-chrome-r14b`) 结束；证据目录 `/tmp/cu-retest/r14/b1/` 全量保留。未改动业务代码，未重编译，未 commit/push，未触碰真实邮件、未点发送，未接管既有浏览器，未影响其他 Agent。
