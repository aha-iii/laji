# Computer Use 真机复测 · R12 快测（5 分钟时间盒，2026-12-21）

## 首屏四行

1. **版本**：`laji-cu` md5 **`c2511048e0856207d513e54b339728fb`**（1,807,016 B，12-21 14:53）；**跑的是冻结副本** `/tmp/cu-retest/r12/frozen/laji-cu`（与源文件 md5 一致），未重编译、未改源码。
2. **小变化感知（B 组）**：36×36 按钮变色 **6/6 命中**；单字符 `x` **6/6 命中**；静态页（负例）**0/6 误报**。（R11 同口径为 0/10、0/10、0/10 → 阈值问题在本构建上已消除。）
3. **基线污染（C 组）**：导航后立即布防 **0/3 假命中**；稳定后布防 **0/3 假命中** → R11 观察到的"3/3、0 ms 假命中"**本轮未复现**（n=3+3，样本很小，只能记"未复现"不能记"已修"）。
4. **取帧性能（A 组）**：热帧 24 次 **P50 5.65 ms / P95 8.00 ms**（min 3.4 / max 9.4）；10 s 窗口 seq 差分 **有效 FPS 23.12**（`capture:"stream"`，seq 重复 0）。

> 时间盒说明：实际驱动侧耗时 **66.7 s**（`metrics/quick.json` → `t_end`），加上冻结/起 Chrome/像素复核共约 6 min 墙钟；**未超测**，也未补样本凑数。

---

## 一、条件、样本、原始路径

| 项 | 条件 | 样本 | 原始数据 |
|---|---|---|---|
| B1 btn | `r12-regions.html?mode=btn&delay=1500`，36×36 按钮 `#172331 → #f8cc55` | 6 次 | `r12/metrics/quick.json` → `B.btn` |
| B2 typing | `mode=typing&delay=1500`，`#glyph` 插入一个 `x` | 6 次 | `B.typing` |
| B3 static | `mode=static`（无可见变化） | 6 次 | `B.static` |
| C | `mode=btn&delay=5000`：导航后 0.10 s 布防 vs 1.30 s 布防 | 3 + 3 次 | `C.immediate` / `C.stable` |
| A | 同页连续 24 次 `frame` + 10 s `seq` 采样 | 24 帧 / 10 s | `A.hot_raw` / `A.fps_*` |
| D | `mode=target`（按钮 + 广告同时变），传/不传 `region_target=[95,271]` | 各 1 次 | `D.no_target` / `D.with_target` |
| 像素复核 | 变化前后各截一帧做全分辨率差分，证明"变化真的只有那么大" | btn/typing 各 1 组 | `r12/shots/px_{btn,typing}_{a,b}.png` |

统一参数：`regional=true`、`max_edge=1600`、`observe_changes=<唯一递增 token>`、`run_id=r12-quick`、`capture` 全程 `stream`。

---

## 二、结果与判定

### B 组：小目标变化（R11 的 P0 是否修好）

| 用例 | 命中 | `changed_cells` | `detail` | `detail.box` | 真实变化框（像素差分，0–1000 归一） | 真实变化面积 | 判定 |
|---|---|---|---|---|---|---|---|
| btn 36×36 | **6/6** | 33 | 有 | `[0,156,208,407]` | `[80,274,110,312]`（96–132 × 258–294 px） | 0.114% 画面 | **通过（检出）** |
| typing 单字符 | **6/6** | 4 | 有 | `[42,406,250,719]` | `[151,554,160,567]`（9×13 px） | 0.008% 画面 | **通过（检出）** |
| static 负例 | **0/6** | 0 | 无 | — | 无 | 0 | **通过（不误报）** |

- **`changed_cells` 已能到 4**（typing）——上一版 R11 里 4 格级别的变化是 0 命中的；说明触发阈值确实下调或被 tile 粒度重算过。
- **但 box 精度塌了（新发现，P1）**：预测框 `[0,156,208,407]` 占总面积 **5.2%**，真实变化 `[80,274,110,312]` 只占 **0.114%**，即**放大 45 倍**，IoU **0.022**；typing 更差（IoU **0.002**）。证据图 `r12/shots/px_btn_{a,b}.png`。
  → 含义：**"知道变了"有了，"知道变在哪"还很粗**。`detailCrop` 会按这个粗框裁剪，等于给上层一张"含目标但框大 45 倍"的局部图。
- 源码对应：`desktopFrameChanged`（`helper.swift:2350-2362`）、`pageChanged`（`chrome.swift:259`）、`RegionGrid.delta` 的 tile 合并与 `box` 归一化（`helper.swift:2297-2333`）、`detailCrop`（`helper.swift:2335-2345`）。

### C 组：布防基线是否被"导航"污染

| 布防时机 | 假命中 | 观测 |
|---|---|---|
| 导航后 **0.10 s** 立即布防 | **0/3** | 3 次均无事件；`observation` 均非 0，`capture` 均 `stream` |
| 导航后 **1.30 s** 稳定布防 | **0/3** | 同上 |

R11 里"布防后 0 ms 就收到事件"的现象（当时 3/3）**本轮 6 次布防里一次都没出现**。可能原因（未区分，样本不足）：① 构建已改（`arm` 的基线时间戳类修正）；② R11 那次是"导航尚未落实到流帧"的时序耦合，本轮夹具改成了"单次变更、无标题变化"（`fixtures/r12-regions.html` 注释明确"One mutation per navigation"），把 R11 夹具的 `t=`/`n=` 标题噪声去掉了。**标注：未复现，非"已修复"证据。**

### A 组：热帧与有效帧率

| 指标 | 值 |
|---|---|
| 热帧 n=24 | **P50 5.65 ms / P95 8.00 ms**（min 3.4 / max 9.4） |
| 10 s 有效 FPS（seq 差分） | **23.12**（`seq` 窗口内单调递增，重复 0） |
| `capture` | 全程 `stream`（无 `screencapture` 回落） |

与 R11 同口径（P50 6.0 / P95 9.5、23 fps）一致；**24 FPS 配置下仍稳定在 23 fps 附近**，不是 30/60 号段。

### D 组：`region_target` 是否真的优先覆盖小目标

| 用例 | 传入 | `changed_cells` | `detail.box` | 命中区域 |
|---|---|---|---|---|
| 不传 | — | 2313 | `[500,219,1000,781]` | **右侧广告**（31vw×32vh 的大块） |
| 传 `[95,271]`（按钮中心） | 有 | 2313 | `[0,156,208,407]` | **左侧按钮** |

- **判定：通过（首次拿到正面证据）**。R11 因"小目标没有 box"无法验证这条，本轮小目标有 box 了，`region_target` 立刻改变输出：同一页面、同一 `changed_cells`（2313），box 从广告区切到按钮区。
- `max_edge` 两例都是 768（有 `detail` 时按 `min(requested,768)` 压全局图），取帧 7.2 / 4.9 ms。

---

## 三、本轮未测（时间盒）

以下项目**完全没有跑**，不要拿 R11 数据顶替，也不要当成本轮结论：

1. 每类 ≥30 次样本的统计（本轮 B 组只有 6 次/类，C 组 3+3 次）——**不做百分比达标**。
2. **G 组**（异常恢复、窗口隔离、10 分钟稳态、RSS/CPU 曲线、`finish` 后资源回收）：全部未测。
3. **E 组**（Runtime↔模拟模型、131 个离线测试、SSE/延迟阶梯、多图/单图/历史图载荷）：全部未测。
4. **F 组** `desktop_image_wire`（图像线格式/字节预算）。
5. **H 组**六类交互（点击/输入/滚动/拖拽/键盘/切窗）端到端。
6. 与 R11 的逐项回归（`screencapture` 回落、headless 建流机制、`finish` 惰性语义、RSS 增长）——未复测。
7. 真机端到端时延（无模型 Key）+ 变化事件到 planner 的完整链路——未测。
8. `desktop-cu` 其他窗口形态（最小化/移动/缩放）本轮未做。

---

## 四、结论

- **R11 的 P0「小面积变化完全漏报」在 `c2511048` 上不复现**：36 px 按钮 6/6、单字符 6/6，且静态 0/6 不误报 —— 这是本轮唯一能下的"通过"判定，但样本仅 6，**不写成百分比达标**。
- **换来的新问题（P1）**：box 精度极差（IoU 0.022 / 0.002，框面积放大约 45 倍），`detail` 会围绕一个"过大的框"裁剪。建议在 `RegionGrid.delta` 之后补一次**box 收缩**（用原始灰度在 box 内做一次 8×8 细化，或直接用 `detailCrop` 前的像素差分收紧边界）。
- **`region_target` 首次验证通过**：同一画面、同一 `changed_cells`，box 从广告区切换到按钮区。
- **基线污染未复现**（0/3 + 0/3），但样本太小且夹具已改，**不能记"已修"**。

---

## 五、路径

| 类别 | 路径 |
|---|---|
| 冻结被测体 | `/tmp/cu-retest/r12/frozen/laji-cu`（md5 `c2511048e0856207d513e54b339728fb`） |
| 指标 | `/tmp/cu-retest/r12/metrics/quick.json`（含每 trial 的 `observation/baseline_seq/capture/hit`、`A.hot_raw`、`C.*`、`D.*`） |
| 像素证据 | `/tmp/cu-retest/r12/shots/px_{btn,typing}_{a,b}.png` |
| 脚本 | `/tmp/cu-retest/r12/scripts/{driver.py,quick.py}` |
| 夹具 | `docs/internal/computer-use/fixtures/r12-regions.html`（只读，未改） |
| 测试 Chrome | `--user-data-dir=/tmp/cu-chrome-r12`（pid 91052，本轮自建，收尾已关） |

复现：`python3 /tmp/cu-retest/r12/scripts/quick.py <chrome_pid>`（先 `open -na "Google Chrome" --args --user-data-dir=/tmp/cu-chrome-r12 <fixture>?mode=btn&delay=4000`）。
