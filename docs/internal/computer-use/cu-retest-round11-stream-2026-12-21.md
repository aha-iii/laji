# Computer Use 真机复测 · R11「持续视觉感知」专项（2026-12-21）

> 只测不改码：未改源码、未 commit/push/reset、未重编译覆盖驱动、未改生产配置、未用真实模型 Key、截图未外发。
> 原始数据根目录：`/tmp/cu-retest/r11/`（`metrics/` `logs/` `shots/` `scripts/` `html/` `frozen/` `h/`）。

---

## 首屏：10 个问题的直接回答

| # | 问题 | 结论（一句话） | 硬证据 |
|---|---|---|---|
| 1 | 测试的准确版本 | `laji-cu` **md5 `0c83f51a78c05c1eeed481863e5b73cc`**（1,764,280 B，12-21 13:16），全程跑的是**冻结副本** `/tmp/cu-retest/r11/frozen/laji-cu`；仓库 `target/release/laji-cu` 已被并行进程清空/重建，**实验期间不存在**，故不存在"被测体被换"的可能，但也不能再复跑同构建 | `frozen/` 三份 md5；`git log` HEAD `85d39e9`，开工时脏 104 项（收工 105＝仅多本文档） |
| 2 | 持续采集到底有没有运行 | **在跑，而且是真的 SCK 流**。带 `run_id` 时 `capture:"stream"` 占绝对多数（A/B/C/E/F 各组帧几乎全部为 `stream`），帧率由 `frame_timing.seq` 单调递增证实；**不带 run_id 时完全不建流**，永远走 `screencapture_window` | `metrics/a_matrix.json`、`b_fps_*.json`、`c3_notify.json`、`e_regions.json`、`f_resources.json` |
| 3 | 24 FPS 实际达到多少 | **22.97–23.22 fps**（4 类页面 ×30 s，端点差分 22.97/23.22/23.20/22.98；最小二乘 22.99/23.19/23.21/23.03；seq 重复率 **0**）。即 24 FPS 目标的 **95.7%–96.8%** | `metrics/b_fps_{static,num100,anim,raf60}.json` |
| 4 | 真实热帧 P50/P95 | 100 次/变体：`p50 6.0 / p95 9.5 ms`（纯 headless）；`p50 12.6 / p95 16.4 ms`（UI 形态）；`p50 4.2 / p95 16.1 ms`（regional=true）；`p50 5.8 / p95 9.3 ms`（wait_change=false） | `metrics/b_hot.json` |
| 5 | R10 的 314–400 ms 从哪来 | **当前构建上，这个量级只出现在"冷启动/未建流"路径，稳态不是这样**。冷启动首帧 = `screencapture_window` 子进程：本次实测 **342.4–414 ms**（A 组）、381/402/412/413 ms（B 组），与 R10 的 314–400 ms 同量级；**热帧（流已建立）只要 4–13 ms**，差 30–80 倍。⚠️ R10 测的是另一构建 `ff266f34…`，故只能记"同量级、同路径类型"，**不能断言 R10 的每一次都是冷启动** | `a_matrix.json`→`first_frame_ms/first_frame_capture`；`b_hot.json`→`cold_first` vs `variants` |
| 6 | 变化帧主动推送是否贯通 | **贯通，但只对大范围变化贯通**。130 次布防 **130/130 成功**（返回非 0 observation），事件延迟 **P50 50 ms / P95 63 ms**（区间 23–67），**零重复事件、静态页 0 误报**；但 130 次里只有 **70 次真的收到事件**，另有 60 次是"变化幅度太小、检测器认为没变" | `metrics/c3_notify.json`；`shots/vis_*.png` |
| 7 | 增量视觉有没有实际生效 | **生效**。9/9 九宫格用例都返回了 `detail`（局部 JPEG 16–32 KB）+ `box`，并且**全局图自动从请求的 1600 压到 768**（`maxEdge = min(requested,768)`）；预测框与真实像素框 IoU 0.279–0.42。但 36×36 按钮级别的小变化**完全不触发** | `metrics/e_regions.json`；`shots/E_*_evidence.jpg` |
| 8 | 哪一层是最大的延时来源 | **建流冷启动层**：首个 stream 帧出现在 cold 之后 **858–887 ms**，冷启动首帧还要先付 **342–414 ms** 的 `screencapture` 子进程；稳态下最大头变成**变化检测的粒度限制**（不是时间，而是"看不见"），单次取帧 4–13 ms、变化通知 40–60 ms 都不算瓶颈 | `b_fps_*.json`→`first_stream_frame`；`c3_notify.json` |
| 9 | 哪些问题仍然存在 | ① 小面积变化漏报（`<≈1%` 画面）→ 点击后小控件变化完全静默；② 36 px 级别目标连 `changed_cells` 都是 -1；③ `region_target` 优先级**未能验证**（用例没构造出按钮 box）；④ 流式运行 60 s 内 RSS 141→333 MB 且 `finish` 后不回落（361 MB 驻留）；⑤ headless 能建流与源码 `main.swift:589` 推断相反，机制未定；⑥ 一次未复现的 `arm=0`（5 连）；⑦ 预览开关无协议入口，只能用 finish/frame 替代 | 见 §3–§9 |
| 10 | 距 Skydive 级流畅还缺什么 | 帧率层面**已经够**（23 fps），缺的是**感知粒度与自适应**：整窗 64×40 采样 + 80 个 8×4 tile 的固定阈值把"一屏里变了一小块"判成"没变"；缺"变了一点 → 立刻只重采样那一块 → 再判断"的闭环；缺 change 事件到 planner 的端到端取证（H 组只到单元层）；冷启动仍需 0.86 s 才见到第一帧流画面 | §10 |

---

## 0. 门声明、被测体与环境

- **被测体**：`/tmp/cu-retest/r11/frozen/laji-cu`，md5 `0c83f51a78c05c1eeed481863e5b73cc`；同目录 `laji` `477d969af7f81e7f1f7106c9d54d1ddb`、`liblaji_host.dylib` `ec3fd47480a4c8ad194a23ebed6d8c62`。
- **版本漂移（必须记录）**：`/Users/lucongming/workspace/aha/laji/target/release/` 在 13:2x 被并行 Agent 清空，`laji-cu` 至今**不存在**（只剩重建出来的 `laji`，md5 与冻结副本一致）。因此本轮所有数据**只能**归因于冻结副本；报告中的每一次测量都通过 `Driver(bin_path=FROZEN)` 显式指向它。
- **与 R10 不同构建（归因边界）**：R10 测的 `laji-cu` 是 `ff266f34…`，本轮是 `0c83f51a…`。两个构建**不同**，所以本报告对 R10 的任何"更正"都限定为"在当前构建上成立"；`ff266f34` 已不存在，无法对照复跑，涉及 R10 归因的地方一律记"未定"而不是"R10 测错了"。
- **仓库状态**：`main` @ `85d39e9`，脏 104 项，未 commit / 未 push / 未 reset；本轮未写任何仓库文件（除本文档与结论追加）。
- **环境**：macOS 27.2.1（26B131），1920×1080 @240 Hz；`ax_trusted` / `screen_capture` / `input_tap` 全 true；`policy.level=allow`、`pause_on_human=false`。
- **被测目标**：测试专用 Chrome `pid 73081`（`--user-data-dir=/tmp/cu-chrome-r11`），窗口 `wid 94986`，bounds `{22,52,1222,987}`。**未触碰**：用户默认 profile Chrome、旧测试 Chrome `59244`、其他 Agent 的 `laji-cu`/Electron 进程、任何用户笔记与标签页。
- **时钟基准**：页面侧用 `Date.now()` 写入 `title`（`last=`/`clk=`），测量侧用 Python `time.time()`；同一台机器同一时钟，用于"变化发生→事件到达"的延迟计算，双向误差 <2 ms。
- **双口径分母**：所有比例都写成 `命中/总数`。C 组的分母是"布防成功次数"（130），不是"请求次数"；B 组 fps 的分母是"真实新帧 seq 差"，不是"请求频率"。

---

## 1. 方法与工具

- 常驻单进程驱动器 `scripts/driver.py`（起一个 `laji-cu`，stdin 写 JSONL 请求，独立线程读 stdout 事件），所有实验通过它下发 `frame` / `write` / `read` / `finish`。
- **并发纪律（本轮踩过的坑，写进方法）**：任一时刻只允许**一个**驱动占用窗口。中途出现过多实例互抢窗口导致的"帧与标题不一致、全部 0 命中"假象，已按 PID 精确清理后复测；本报告所有数字都来自**单实例**运行。
- 夹具三处**必须修**的坑（已写进 `html/*.html`，证据 `shots/vis_*.png`）：
  1. 100% 覆盖的 `<canvas>` 会挡掉 `body` 背景改动 → 改为直接画在 canvas 上；
  2. 后置的 `#tall` 竖条盖住 `#modal/#field/#spin/#caret` → 改 `z-index:-1`；
  3. 第一次"变化"原来是白→白（`n%2` 先取色后自增）→ 改为先自增，保证首次变化就有可见差异。
- **可见性先证**：每个模式在变化前后各截一帧做像素差分（`160×100` 灰度，阈值 12），确认变化"肉眼可见"之后，才把 0 命中归因给驱动器（`metrics/c_visibility.json` 同口径数据见 §4 表）。

---

## 2. 实验 A：激活矩阵（谁能让流真的跑起来）

条件：8 组 ×30 s，每组每秒 1 次 `frame`（`max_edge=640`），同一窗口、同一进程；样本 8 组 × 30 帧 ≈ 240 次请求。原始数据：`metrics/a_matrix.json`。

| 组 | 形态 | capture 分布 | `frame_timing` | `seq_span`(30 s) | 冷启动首帧 | 判定 |
|---|---|---|---|---|---|---|
| A1 | headless，**无 run_id** | `screencapture_window: 13` | 无 | — | 369.3 ms（screencapture） | 流**不建** |
| A2 | headless + run_id | `screencapture_window:2, stream:13` | 有 | 554 | 362.4 ms（screencapture） | **建流**（≈18.5 fps） |
| A3 | UI，无 run_id | `screencapture:1, stream:14` | 有 | 304 | 360.1 ms | 建流（≈10 fps＝12 FPS 档） |
| A4 | UI + run_id | `screencapture:1, stream:14` | 有 | 591 | 373.0 ms | 建流（≈19.7 fps） |
| A5 | UI + run_id（复现 4） | `stream:14` | 有 | 588 | 342.4 ms | 建流（稳定复现） |
| A6 | UI + run_id 后转非 scoped | `screencapture:1, stream:22` | 有 | 824 | 349.6 ms | **切非 scoped 不停流** |
| A8 | headless + run_id + observe_changes + regional | `screencapture:1, stream:13` | 有 | 588 | 357.4 ms | 建流 + 布防成功（obs≠0） |
| A8u | UI 同配置 | `screencapture:2, stream:13` | 有 | 557 | 366.4 ms | 建流 + 布防成功 |

**结论**
- 建流的**硬开关是 `run_id`**（`helper.swift:3375-3402` `scoped = !run.isEmpty && explicitWindow != nil && revision != nil`；对照 `helper.swift:3576` `minimumFrameInterval = 1/(captureRun == nil ? 12 : 24)`）。**没有 run_id 就没有 24 FPS**。
- 12 FPS / 24 FPS 两档在真机可观测：A3（无 run）≈10 fps，A4/A5（有 run）≈20 fps（30 s 窗口内含建流期，故低于稳态 23）。
- **scoped → 非 scoped 不会停流**（A6），但 `finish` 会（§7 G9）。
- **与源码推断冲突的一处（必须记）**：`main.swift:589` 在 headless 下直接 `runInputLoop()`、主线程阻塞在 `readLine`，按代码推断 `DispatchQueue.main.async` 里的建流闭包不会执行、headless 不可能建流；**实测 A2/A8 明确建流并跑出 18 fps**。机制未定位 → 归 F（尚未验证原因），不作为缺陷结论。

---

## 3. 实验 B：帧率与真实热帧

### 3.1 采集帧率（4 类页面 ×30 s，每 250 ms 采一次 `frame_timing.seq`）

原始数据：`metrics/b_fps_{static,num100,anim,raf60}.json`（每组 n=115–116 个采样点）。

| 页面 | 端点差分 fps | 最小二乘 fps | seq 重复率 | 瞬时 fps 中位 | 帧龄 age P50/P95 | 冷启动首帧 | 首个 stream 帧（时刻/耗时/seq） |
|---|---|---|---|---|---|---|---|
| static | 22.98 | 23.03 | 0 | 23.1 | 41 / 58 ms | 381.1 ms | 858.3 ms / 6.1 ms / seq 10 |
| num100 | 22.97 | 22.99 | 0 | 23.0 | 38 / 55 ms | 412.0 ms | 886.1 ms / 5.9 ms / seq 9 |
| anim | 23.22 | 23.19 | 0 | 22.9 | 42 / 58 ms | 402.5 ms | 880.5 ms / 7.0 ms / seq 10 |
| raf60 | 23.20 | 23.21 | 0 | 23.2 | 37 / 57 ms | 413.7 ms | 886.8 ms / 11.4 ms / seq 11 |

采样口径写在每个 JSON 的 `sampling_note` 里：seq 只在 SCK 新帧到达时 +1，**seq 差分 = 真实采集帧率**，与"请求频率"无关；每 250 ms 采样，端点差分误差上界 ≈0.03 fps。

**判定：达标（A 类真机通过）**。24 FPS 配置下稳定跑到 23 fps，四种页面形态（静态、100 个动画元素、逐秒背景、`requestAnimationFrame` 满帧）**互不影响**，seq 无重复说明不是同一帧被反复读出。

### 3.2 热帧（每变体 100 次连续 `frame`，同一静态页）

原始数据：`metrics/b_hot.json`。

| 变体 | n | P50 | P95 | max | min |
|---|---|---|---|---|---|
| headless、非 regional、非 UI | 100 | **6.0** | **9.5** | 18.2 | 2.5 |
| UI 形态（带控制条+预览） | 100 | 12.6 | 16.4 | 51.9 | 6.3 |
| regional=true | 100 | 4.2 | 16.1 | 17.4 | 1.1 |
| wait_change=false | 100 | 5.8 | 9.3 | 9.8 | 2.4 |
| wait_change=true（静态页，超时 400） | 100 | 413.4 | 421.1 | 425.3 | 406.4 |

- **热帧 4–13 ms**，UI 形态每帧多 ~6 ms（面板/预览窗口自身渲染开销）。
- `wait_change=true` 在**没有变化**时正确走满超时（`waited_ms=400/406/407`、`changed=false`），不是卡死。
- `changed_cells`：第一个 regional 帧恒为 -1（无 previous），其后恒为 0（静态页无变化）——符合设计。

---

## 4. 实验 C：变化帧主动通知（本组的核心，也是最容易误判的一组）

### 4.1 协议（为什么必须这样测）

`arm` 与"变化"必须**分两步**：先布防（`observe_changes=<token>`，基线＝当帧），再让页面自变。若布防发生在导航之后、变化之前，`WindowFrameStream.arm` 会立刻对当前帧 `consume` 一次（`helper.swift:3251-3259`），此时若旧画面与新画面不同就会**立刻误报**（首次实测就撞上了：事件在 arm 后 0 ms 到达）。因此本组统一用：
导航 → 等 0.55 s（页面已渲染、导航变化已被基线吸收）→ `frame(observe_changes=token)` → 页面在 1.5 s 时自变 → 用页面自身 `last=`（`Date.now()`）与事件到达的墙钟算延迟。

### 4.2 结果（14 类 ×10 次，共 130 次；样本 130/130 布防成功）

原始数据：`metrics/c3_notify.json`；夹具可见性证据：`shots/vis_<mode>_{a,b}.png`。

| 变化类型 | 变化实际像素（160×100 差分） | 命中 | 延迟 P50 / P95（ms） | 判定 |
|---|---|---|---|---|
| full 全屏换色 | 14406 | **10/10** | 51.5 / 63 | 通过 |
| half 上半屏换色 | 7200 | **10/10** | 39.5 / 59 | 通过 |
| p50 50%×50% 方块 | 3771 | **5/5** | 50 / 52 | 通过 |
| p25 25%×25% 方块 | 1008 | **5/5** | 60 / 62 | 通过 |
| p10 10%×10% 方块 | 181 | **10/10** | 46 / 65 | 通过 |
| p5 5%×5% 方块 | 53 | **0/10** | — | **漏报** |
| p1 1%×2% 小块 | 14 | **0/10** | — | **漏报** |
| modal_in 弹窗出现（200×130，带 3 px 深边框） | 174 | **10/10** | 45 / 56 | 通过 |
| modal_out 弹窗消失 | 172 | **10/10** | 50.5 / 56 | 通过 |
| typing 输入框多一个字符 | 8 | **0/10** | — | **漏报** |
| spinner 30 px 圆环旋转 40° | 22 | **0/10** | — | **漏报** |
| caret 3×24 px 光标显隐 | 8 | **0/10** | — | **漏报** |
| scroll 整页横条纹位移 60 px | 4763 | **10/10** | 50.5 / 60 | 通过 |
| static 静态页（负例） | 1（标题时钟抖动） | **0/10** | — | **正确不报** |

汇总：**70/130 命中；延迟 P50 50 ms、P95 63 ms、min 23、max 67；同 token 重复事件 0；静态页误报 0/10**。

### 4.3 判定与阈值定位

- **贯通（A 类真机通过）**：布防 130/130 成功，事件走 `{"event":"scene_changed","observation":<token>}` 异步通道，`observation` 与请求 token 一一对应（无串号、无过期 observation 事件）。
- **但检测阈值是"面积 + 对比度"双硬门槛（B 类真机失败，对小变化）**：源码 `desktopFrameChanged`（`helper.swift:2350-2362`）＝ `pageChanged`（64×40＝2560 采样中有 >64 个采样点差 >12，`chrome.swift:259`）`||` 80 个 tile（8×4 采样）中任一块有 ≥10 个点差 >24。按窗口 1222×987 折算，一个 tile ≈ 153×82 px：
  - 10%×10%（122×90 px，≈1% 面积、高对比蓝）→ 命中；
  - 5%×5%（61×45 px，≈0.25% 面积）→ **漏**；
  - 30 px 圆环、单字符、光标 → 远小于一个 tile，**必然漏**；
  - 弹窗 200×130 能中，是因为 3 px 深色边框在 tile 内贡献了足够多高对比采样点。
- **语义后果（要写进结论）**：`observe_changes` 能告诉你"页面整体换了"，**不能**告诉你"你刚点的那颗按钮变了"。小控件点击、输入框回显、下拉箭头、加载转圈这类"局部小变化"全部静默 → 上层要么继续轮询，要么误判"没反应"。这是"距 Skydive 级流畅"最实质的差距。

---

## 5. 实验 D：`wait_change` / `timeout_ms` / `settle_ms`

条件：`html/wait.html`（按钮 + 900×420 高对比色块）；协议＝导航 → 普通 `frame` 建基线 → `read`（AX 快照）→ 按名字 `click` → 立即 `frame(wait_change=true, timeout_ms=…, settle_ms=40)`；每场景 5 次。原始数据：`metrics/d_wait.json`。

| 场景 | changed | `waited_ms` P50 | 点击→返回 P50/P95（ms） | 判定 |
|---|---|---|---|---|
| 点击后 0 ms 变化 | 5/5 | 0–39 | 18–54（首 2 次含冷启动 1581/1592） | 通过 |
| 50 ms | 5/5 | 9 | 21 / 32 | 通过 |
| 100 ms | 5/5 | 23 | 35 / 52 | 通过 |
| 300 ms | 5/5 | 218 | 227 / 252 | 通过 |
| 800 ms | 5/5 | 726 | 739 / 766 | 通过 |
| **无变化**（`timeout_ms=800`） | **0/5** | 802 | 813 | **正确超时，不误报** |
| 持续动画 2 s（25 帧/80 ms） | 5/5 | 5 | 10 / 43 | 通过（首帧变化即返） |
| 连续渲染（12 帧/150 ms） | 5/5 | 68 | 78 / 103 | 通过 |
| 冷启动首帧 `wait_change`（不点击，3 个新进程） | 0/3 | 0 | — | 未验证（`capture=screencapture`，走不到流分支） |

**判定：A 类真机通过。** 关键数字：`wait_change` 命中后**在变化后约 10–40 ms 返回**，相对"页面自变"几乎无额外代价；`settle_ms=40` 吸收动画不造成额外等待（动画场景 5 ms 即返）。`changed` 与真实像素变化一致（无变化 0/5 误报）。

**一个必须记的负例**：第一版夹具的"变化"是浅底色 + 小字（背景差仅 7 灰度），肉眼可见但 `changed` 恒为 false（5/5 → 修夹具后 5/5 true）。这与 §4.3 的阈值结论一致：**同一套阈值也决定 `wait_change` 的 `changed` 语义**。

---

## 6. 实验 E：增量视觉（全局图 + 局部高清 + `region_target`）

条件：`html/grid.html`（1600×1000 九宫格，整页 `scale(0.72)` 缩进窗口），每用例 2 次；步骤＝全分辨率截图 S0 → 布防 → 等事件 → 截图 S1 → `frame(regional=true, max_edge=1600)`；用 S0/S1 像素差分的连通域算"真实变化框"，与返回的 `detail.box` 求 IoU。原始数据：`metrics/e_regions.json`；可视化证据：`shots/E_<case>_{i}_evidence.jpg`（绿框＝实际、红框＝预测）。

| 用例 | `changed_cells` | `detail` | 全局图最大边 | 全局 JPEG | 局部 JPEG | IoU（预测 vs 实际） | 取帧耗时 |
|---|---|---|---|---|---|---|---|
| cell1 | 437 | 有 | **768**（请求 1600） | 28.9 KB | 32.3 KB | 0.42 | 19.2 ms |
| cell2 | 438 | 有 | 768 | 29.5 KB | 25.0 KB | 0.314 | 18.7 ms |
| cell3 | 438 | 有 | 768 | 29.3 KB | 24.2 KB | 0.344 | 17.2 ms |
| cell4 | 438 | 有 | 768 | 29.2 KB | 20.3 KB | 0.373 | 14.9 ms |
| cell5 | 438 | 有 | 768 | 29.5 KB | 19.0 KB | 0.279 | 21.5 ms |
| cell6 | 112 | 有 | 768 | 28.2 KB | 21.7 KB | 0.305 | 22.1 ms |
| cell7 | 456 | 有 | 768 | 29.2 KB | 21.8 KB | 0.416 | 14.0 ms |
| cell8 | 464 | 有 | 768 | 29.6 KB | 16.7 KB | 0.279 | 28.8 ms |
| cell9 | 466 | 有 | 768 | 29.5 KB | 21.2 KB | 0.306 | 15.9 ms |
| ad_only（440×280 广告刷新） | 378 | 有 | 768 | 27.6 KB | 20.5 KB | 0.248 | 13.5 ms |
| **btn_only（36×36 按钮变色）** | **-1** | 无 | **1600** | 77.1 KB | — | — | 18.8 ms |
| both_no_target（按钮 + 广告同时变） | 387 | 有 | 768 | 27.8 KB | 20.5 KB | 0.248 | 17.9 ms |
| **both_with_target（带 `region_target` 指向按钮）** | 386 | 有 | 768 | 27.9 KB | 20.5 KB | 0.248 | 12.7 ms |

**判定**
- **增量视觉 A 类真机通过（9/9 九宫格）**：`detail` 一定出现在"有 delta box"的时候，且**全局图自动降到 768**（`helper.swift:2562` `maxEdge = detail.isEmpty ? requested : min(requested,768)`），带宽从 77 KB 降到 28 KB（**-63%**）。
- **IoU 0.25–0.42 偏低**：`detail.box` 明显大于真实变化块（因为 `RegionGrid` 是 24×16 tile 粒度 + `RegionGrid.delta` 要求 `count>=6 && count<1536`，`helper.swift:2297-2333`），且我的"实际框"是 160×100 采样，两者粒度不同；证据图里可以直接看到红框把不止一个格子框住。**这不是 bug，是粒度**，但它解释"为什么小目标不触发"。
- **`region_target` 未验证**：`both_with_target` 返回的框与 `ad_only` 完全相同（广告区），因为按钮变化没产生任何 tile → 传了 `region_target` 也没有可加权的 box。按 `helper.swift:2549-2552` 的 `score = weight + (target 落在 box 内 ? 6144 : 0)`，只有当 target 落在**已有 box** 里才起作用。**这条不能写成"优先级失效"，只能写"未验证"。**
- **btn_only 是 E 组唯一失败项**：`changed_cells=-1`（无 previous 或 delta 未计算）+ 全局图维持 1600/77 KB → 小目标完全不进增量通道。

---

## 7. 实验 F 与 G：资源、异常恢复与窗口隔离

### 7.1 F：六个状态 ×60 s（原始数据 `metrics/f_resources.json`）

| 状态 | CPU（`ps %cpu` 均值，n=112） | RSS 首→末 | 线程峰值 | `frame` 次数/`capture` | `screencapture` 子进程 | 临时文件 |
|---|---|---|---|---|---|---|
| idle（不发请求） | **0.0%** | 10.2 → 10.2 MB | 5 | 0 | 0 | 9 |
| static_run（流 + 1 次/秒） | 35.46% | **141.5 → 333.5 MB** | 20 | 56，全 `stream` | **0** | 9 |
| anim_run | 35.19% | 141.4 → 330.2 MB | 20 | 55，全 `stream` | 0 | 9 |
| preview_on（UI 形态） | 35.06% | 205.7 → 381.6 MB | 23 | 55，全 `stream` | 0 | 9 |
| headless_run | 35.68% | 141.5 → 332.2 MB | 20 | 55，全 `stream` | 0 | 9 |
| **after_finish** | **0.07%** | 361.5 → 361.1 MB | 17 | 0 | 0 | 9 |

- **`finish` 真的停流**：CPU 35% → 0.07%。这是"结束后不残留采集"的直接证据。
- **常驻代价 ≈ 单进程 35% CPU、20 线程、RSS 141 MB 起**；24 FPS 采集 60 s 内 RSS 涨到 330–380 MB。
- **两个待查项（不是结论，是观察）**：① RSS 在 60 s 内 +190 MB，是否有缓冲区增长需要 ≥10 min 长跑才能定性；② `after_finish` 的 RSS **不回落**（361 MB 驻留），`stop()` 是否释放帧缓冲存疑（`helper.swift:3951-3957`）。
- **0 个 `screencapture` 子进程**：证明"跑的是流"不是"每秒起一次截图"。

### 7.2 G：异常恢复与窗口隔离（原始数据 `metrics/g_anomaly.json`）

| 场景 | 结果 | 恢复耗时 | 判定 |
|---|---|---|---|
| baseline | `stream`，seq 13 | — | — |
| G1 切到别的应用（Finder 前台） | 仍 `stream`，seq 38，**标题仍是目标窗口的** | — | **不复用其他应用画面** |
| G1b 非前台时布防 | `observation=90111`（非 0），`capture=stream` | — | 布防不依赖前台 app（`isFrontmost` 实为"该 pid 拥有最前窗口"） |
| G3 最小化 → 恢复 | 最小化期间仍 `stream`（seq 85）；恢复后首个 stream 帧 seq 88 | **23 ms** | 不降级 |
| G4 移动窗口（-80,+40） | 首个 stream 帧 seq 112 | **4 ms** | 不降级 |
| G4b 移回 | seq 134 | 7 ms | — |
| G5 缩小到 900×760 | seq 155 | **6 ms** | 不降级 |
| G5b 恢复尺寸 | seq 177 | 4 ms | — |
| G6 新开同应用第二个窗口 | 首帧 `screencapture_window`（409.3 ms），随后恢复 | — | 换窗口需重建流（首帧慢） |
| G6b 关掉多余窗口 | 首个 stream 帧 seq 15 | **1023 ms** | 重建流约 1 s |
| G9 `finish` 后立刻取帧 | `stream`，seq 27（**流仍在**） | — | ⚠️ finish 后同 run 仍能出流帧（与 F 的 CPU 0.07% 并存，说明"停的是排空后的 tick"） |
| G9b 重建 run | seq 27 | 4 ms | — |
| G12 `finish`/`frame` 交替 ×10 | **10/10** 都返回 `stream`，seq 31→65 单调 | — | 反复收尾/重建不掉流 |

**判定：A 类真机通过（窗口隔离与自动重建）**。要点：移动/缩放/最小化**全部自动重建、4–23 ms 内恢复**，不残留旧画面（seq 单调、标题对得上目标窗口）、不返回其他应用画面、不永久降级到 `screencapture`。

**两点如实记录**：
- G6 的"新窗口"是唯一出现 `screencapture` 首帧的场景（409 ms），与 A 组冷启动同因；关闭多余窗口后重建流 **1023 ms**，比移动/缩放慢两个数量级（新窗口 → 需要重新 `SCShareableContent` 匹配）。
- G9 显示 `finish` 之后**同一 run 再发 `frame` 仍然拿到 stream 帧**，说明 `finish` 的"停止"是惰性的（`helper.swift:4391-4395` 只调 `finishCapture`，下一个 `attach` 又把它绑回来）。这与 F 组"finish 后 60 s CPU 0.07%"并不矛盾（F 在 finish 后不再发请求），但**语义上"结束"并不等于"流已断"**，建议上层不要依赖 `finish` 做资源回收。

---

## 8. 实验 H：Rust Runtime 全链路（子实验，模拟验证）

原始数据：`metrics/h-report.md`（29,750 B）+ `/tmp/cu-retest/r11/h/`（隔离 `HOME`、mock 服务、`reqdumps/`、`manifest.json`）。方法：不触发任何 `cargo` 编译，直接跑仓库内**已编译**的测试二进制（`CARGO_TARGET_DIR` 隔离）。

| 测试集 | 结果 |
|---|---|
| `runtime desktop::` | **90 passed / 0 failed** |
| `model openai::desktop_transport` | **4 passed / 0 failed** |
| `tools computer_use::` | **19 passed / 0 failed** |
| `core model_routing` | **18 passed / 0 failed** |
| 合计 | **131 passed / 0 failed** |

自建 `127.0.0.1:18911` OpenAI 兼容 mock（SSE/JSON 可切，延迟阶梯 100/300/500/1000/3000 ms，实测 wall 132/330/526/1037/3028 ms），请求体原样落盘。

**12 条行为判定全部为 D（模拟验证通过）**：旧动作取消、650 ms 前主动通知、SSE 提前派发、非流式、多图（全局+局部）、单图仅全局、历史缩略图、切窗清历史、预算降级、Grounding 150 ms 回退、快判 500 ms 回退、停止/接管阻断。

**必须写明的未取证项（F 类）**：`session_observer` 是 `pub(crate)`，外部工程无法注入；`target/` 冻结未重编，因此**没跑通 Runtime→mock 的端到端链路**，5/6/7/8/9 的 on-wire 请求体（多图/单图/历史图/预算）**没有落盘比对**；真机事件时延、真实模型端到端延迟、fast-judge 准入质量需真机 + 真实 Key 复测。**132 个测试通过 ≠ 端到端链路已验证**。

---

## 9. 源码对撞：实测推翻了哪条静态推断

只读代码地图见 `metrics/code-map.md`（603 行，含行号与关键片段）。三处对撞结果：

| 代码地图的推断 | 真机实测 | 结论 |
|---|---|---|
| #2「headless 主线程阻塞在 `readLine` → 永不建流，必落 `screencapture`」 | A2/A8/B/F 的 headless 组**全部建流**（`capture=stream`、seq 23 fps） | **推断被推翻**；机制未定位（F 类），说明 `main.swift:589` 之外还有能让 main queue 泵起来的路径 |
| 「`finish` 会停流」 | G9：`finish` 后同 run 再取帧仍得 `stream`；F：不再取帧则 CPU 归 0 | **停止是惰性的**，语义需修正 |
| 「降级只在 `capture` 字段与 `frame_fallback` 账本留痕，无独立 degraded 布尔」 | A/B/C/E/F 全部符合：降级只在 `capture` 上可辨（`screencapture_window`） | 一致 |

附：本轮新增确认的阈值链路（`helper.swift` / `chrome.swift` 行号）
`pageSample`(chrome.swift:248，64×48 取前 64×40) → `pageChanged`(chrome.swift:259，>64/2560 采样差 >12) → `desktopFrameChanged`(helper.swift:2350，80 tile 任一 ≥10 采样差 >24) → `SceneAnchor.consume`(helper.swift:3228，每 anchor 只发一次) → `armChanges`(helper.swift:3638) → `didOutputSampleBuffer`(helper.swift:3291，`previewHasContent` 不过则直接 return)。

---

## 10. 六类归档

### A. 确认真机通过
1. **持续采集真的在跑**：带 `run_id` 即建 SCK 流，A/B/C/E/F/G 各组 `capture=stream` 为主线；`screencapture` 子进程计数恒为 0（F 组）。→ §2、§3.1、§7.1
2. **24 FPS 实测 22.97–23.22 fps**（四类页面，seq 重复率 0）。→ §3.1
3. **热帧 P50 4.2–6.0 ms / P95 9.3–9.5 ms**（headless / regional），UI 形态 12.6/16.4 ms。→ §3.2
4. **`wait_change` 命中即返**：变化后 10–40 ms 返回，无变化时正确走满 `timeout_ms`（0/5 误报）。→ §5
5. **变化帧主动通知贯通**：布防 130/130、事件延迟 P50 50 ms / P95 63 ms、重复事件 0、静态页误报 0。→ §4.2
6. **增量视觉生效**：9/9 返回 `detail`，全局图自动 1600→768（-63% 字节），带归一化 box。→ §6
7. **窗口异常恢复与隔离**：移动/缩放/最小化 4–23 ms 自动重建，不串别的应用画面、不残留旧画面。→ §7.2
8. **`finish` 后采集停止**：CPU 35% → 0.07%。→ §7.1
9. **Runtime 离线测试 131/0 全绿**。→ §8

### B. 确认真机失败
1. **小面积变化完全漏报**：p5（≈0.25% 面积）、p1、单字符、30 px 圆环、3×24 光标 → **0/10**；36×36 按钮变色在 E 组 `changed_cells=-1`。→ §4.2、§6
2. **RSS 在 60 s 流式运行内 141→333 MB，`finish` 后不回落（361 MB 驻留）**。→ §7.1（性质待长跑定性，但"不回落"是事实）

### C. 代码存在但未激活
1. **`region_target` 优先级**：代码在（`helper.swift:2549-2552`），但本组未能构造出"按钮落在 box 内"的用例 → 传了也不改变结果。**未验证**，不算失败。
2. **12 FPS 档**（`captureRun == nil` 时 `minimumFrameInterval=1/12`）只有 A3 的 ≈10 fps 侧证，未做长时间稳态采样。

### D. 模拟验证通过
1. H 组 12 条行为点（131 个离线测试 + mock SSE/JSON 延迟阶梯）。→ §8

### E. 环境受阻
1. **预览浮层开关**：协议层无 `preview` 开关入口（`opMonitor` 无 preview 项），只能用 UI/headless 形态与 `finish`/`frame` 交替（G12）替代。→ §7.2
2. **暂停/恢复**：无 pause op，需人工点控制条。
3. **同 bundle 两进程**：为避免干扰其他 Agent 的 Chrome（`59244`），未做；仅做"同应用两窗口"（G6）。

### F. 尚未验证
1. **headless 为何能建流**（与 `main.swift:589` 冲突）。
2. **变化事件 → planner 的端到端链路**（`session_observer` 为 `pub(crate)`，Runtime→mock 未跑通）。
3. **长跑（≥10 min）RSS 曲线**是否收敛。
4. **真机事件时延 + 真实模型端到端延迟**（无 Key）。
5. 一次**未复现**的 `arm=0`：14:00 前后连续 5 次 `arm` 返回 0 且 `capture=stream`，同协议随后恢复（C3 130/130、D 40/40、E/G 全成功）。已排除 `isFrontmost`（Finder 前台时 arm 仍成功 2/2），机制未定位。

---

## 11. 仍存在的问题与修复建议（不改码，只给方案）

| 优先级 | 问题 | 证据 | 建议（对应参数/函数） |
|---|---|---|---|
| **P0** | 小面积变化漏报，导致"点了没反应"无法被感知 | §4.2（p5/p1/typing/spinner/caret 0/10）、§6（btn_only `changed_cells=-1`） | 把固定阈值换成**双阈值 + 局部放大**：其一，`desktopFrameChanged` 增加"小面积高对比"分支（例如单 tile 内 ≥4 点差 >60 即触发，而不是 ≥10 点差 >24）；其二，变化告警同时给出 `box`，由上层决定要不要 `detail`。涉及 `helper.swift:2350` `desktopFrameChanged`、`chrome.swift:259` `pageChanged` |
| **P0** | `arm` 的语义会被"导航/重绘"污染（baseline 与当帧不同即误报） | §4.1（首版 3/3 假命中，0 ms 延迟） | `armChanges` 增加 `baselineAt` 时间戳，只有 `capturedAt > baselineAt` 的帧参与 `consume`；或在 `arm` 时显式丢弃"导航尚未稳定"的帧（`helper.swift:3251-3259`、`3638-3650`） |
| **P1** | 标题/标题栏变化会让增量视觉整体失效 | §6 第二轮 `cells=0`（`old.title == winTitle` 不成立即跳过 delta） | `delta` 的准入条件从"title 相同"放宽到"窗口 id + bounds 相同"，标题只作为提示字段（`helper.swift:2545-2547`） |
| **P1** | `region_target` 只在已有 box 内生效，小目标无 box 就完全无效 | §6（`both_with_target` == `ad_only`） | 允许 `region_target` **自己生成候选框**：target 点周围固定窗口（例如 96×96 px）直接作为 delta 兜底框再 `detailCrop` |
| **P1** | 冷启动到"第一帧流"要 858–887 ms，且首帧先付 342–414 ms 的 `screencapture` | §3.1、§7.2（G6 1023 ms） | `attach` 时预启动 `SCShareableContent` 缓存；首帧改为"异步起流 + 立即返回上一窗口帧"而不是同步 `screencapture`（`helper.swift:3552-3592`、`2460-2470`） |
| **P2** | `finish` 语义惰性：结束后同 run 仍出流帧、RSS 不回落 | §7.2 G9、§7.1 after_finish | `finish` 内显式 `stop()` + 清 `publishedCapture`；帧缓冲池在 `stop` 时归零（`helper.swift:4391-4395`、`3951-3957`） |
| **P2** | UI 形态每帧 +6 ms（P50 6.0→12.6） | §3.2 | 面板/预览只在需要时合成；预览帧走独立低分辨率通道 |
| **P3** | `finish`/`frame` 交替 10 次全部成功但 seq 连续递增 → 无法从 seq 判断"是否换了流" | §7.2 G12 | 每次 `startCapture` 生成 `stream_epoch`，随 `frame_timing` 下发 |

---

## 12. 距 Skydive 级流畅度还缺什么（按层给）

1. **帧层：不缺了。** 23 fps、热帧 4–13 ms、`screencapture` 子进程 0 —— 这一层与"每次截图 300 ms"的时代已经不在一个量级。
2. **变化感知层：缺"亚屏级灵敏度"。** 现在的检测器是"整窗降采样 + 80 个粗 tile"，其分辨率约 153×82 px/tile；低于这个尺度的变化一律看不见（单字符、光标、30 px 转圈）。Skydive 那种"点完立刻知道有没有反应"要求的是**tile 级以下**的敏感度，或者"目标区域单独盯着"的机制。
3. **增量层：缺"自适应闭环"。** `detail` 已经能裁局部，但触发条件是"先有 coarse box"，而 coarse box 恰恰看不见小目标。需要的是"小变化 → 直接对该区域做高分辨率重采样比对"，而不是"粗 box 兜底"。
4. **链路层：缺端到端取证。** 事件能到 stdout，但"H 组的 5/6/7/8/9 没有 on-wire 载荷"，即无法证明 planner 真的拿到并使用了这个事件。这一段要用真实 Key + 可注入 observer 复测。
5. **冷启动层：缺"零等待首帧"。** 0.86 s 才见到第一帧流画面；`finish` 之后重建也要 ~1 s（G6）。SaaS 级体验要求首帧 ≤150 ms。

---

## 13. 附录：复现与路径

```bash
# 被测体（唯一可信）
md5 /tmp/cu-retest/r11/frozen/{laji-cu,laji,liblaji_host.dylib}
# 0c83f51a78c05c1eeed481863e5b73cc  477d969af7f81e7f1f7106c9d54d1ddb  ec3fd47480a4c8ad194a23ebed6d8c62

# 复跑各组（每次只跑一个，别并发）
python3 /tmp/cu-retest/r11/scripts/a_matrix.py
python3 /tmp/cu-retest/r11/scripts/c2_notify.py     # C 组（14 类，含阈值曲线）
python3 /tmp/cu-retest/r11/scripts/d2_wait.py       # D 组
python3 /tmp/cu-retest/r11/scripts/e_regions.py     # E 组
python3 /tmp/cu-retest/r11/scripts/f_resources.py 73081 60
python3 /tmp/cu-retest/r11/scripts/g_anomaly.py
```

| 类别 | 路径 |
|---|---|
| 原始指标 | `/tmp/cu-retest/r11/metrics/{a_matrix,b_fps_*,b_hot,c3_notify,c_visibility,d_wait,e_regions,f_resources,g_anomaly}.json`、`h-report.md`、`code-map.md` |
| 驱动日志（全量 JSONL） | `/tmp/cu-retest/r11/logs/*.stdout.jsonl`、`*.stderr.log`、`c3b_run.log`、`d3_run.log`、`e_run.log`、`f_run.log` |
| 截图证据 | `/tmp/cu-retest/r11/shots/vis_*_{a,b}.png`（可见性）、`E_*_evidence.jpg`（预测框 vs 实际框）、`e2_b.png` |
| 夹具 | `/tmp/cu-retest/r11/html/{notify,wait,grid,perf}.html`（`notify_v2_backup.html` 为修正前版本） |
| 脚本 | `/tmp/cu-retest/r11/scripts/{driver,a_matrix,b_fps,c2_notify,c_vis,d2_wait,e_regions,f_resources,g_anomaly}.py` |
