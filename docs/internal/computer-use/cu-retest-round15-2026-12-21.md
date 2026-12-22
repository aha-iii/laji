# R15 增量真机验收（2026-12-21）

范围：只执行 `docs/internal/computer-use/cu-r15-agent-prompt.md` 的三组增量点（默认 Chrome 无障碍树与按名点击、导航额外等待、`region_target` 入参防误用）。**不重跑** R14 全量，不测双窗、长文、草稿发送、内存、模型端到端。对照 `docs/internal/computer-use/cu-retest-round14-2026-12-21.md`。

**版本门**：驱动 `crates/laji-tools/bin/laji-cu` md5 **`99abdb8fb8be4764f3967b71d5d7b833`**，1,856,904 B，12-21 20:24（与任务书预期一致）；引擎 `target/release/laji` md5 **`f34833ee37e954aefd3bf3d96cafca63`**（20:25）；HEAD **`accbc36`**，脏 53 项；无 cargo/rustc 在跑。冻结到 `/tmp/cu-retest/r15/b1/frozen/laji-cu`（+`laji-cu.bin`），`cmp` 对照源文件与副本均 **IDENTICAL**，md5 同源，**全程只跑冻结副本**；实际执行进程路径由 `ps -o command=` 逐次核对（见 §1.1 argv 列）。未改业务代码、未重编译、未 commit/push。

**自检（冻结副本）**：`--self-test headless_queue` → `{"self_test":"headless_queue","ok":true}`，EXIT=0；`--self-test control` → `ok:true`，**128 项 checks 全 true**（无 false），其中本轮相关新增项包括 `web_ax_cold_budget`、`web_ax_warm_skip`、`web_dom_id`、`web_field_allowed`、`region_target_point`、`region_target_box_rejected`、`region_target_bool_rejected`、`region_target_bounds`。日志 `logs/selftest_headless_queue.log`、`logs/selftest_control.log`。

**环境**：macOS，1920×1080；`ax_trusted`/`screen_capture` 均 true；`CGSSessionScreenIsLocked` 不存在（全程未锁屏）；开测前前台为 Antigravity（`metrics/g1.json:env.front_at_start`；与任务书提到的豆包不同，实测以记录为准），每次冷测用 `activate` 把目标 Chrome 抬到前台并用 `CGWindowListCopyWindowInfo` 核对窗口（标题 + bounds + pid），驱动侧再核 `front`。
**辅助工具检查**：`VoiceOver`/`VoiceOverServer`/`Switch Control`/`axuielement` 均未运行；只有系统 `AccessibilityUIServer`、`mediaaccessibilityd` 与豆包自带浏览器 Helper 的 `accessibility_helper` 常驻（非目标进程）。即**除本测试驱动外无其它客户端在读 Chrome 网页树**。
**测试实例**：Chrome **159.0.8154.110**，全部独立临时 profile（`/tmp/cu-chrome-r15-*`），默认组**从不**加 `--force-renderer-accessibility`（argv 逐次存证）。
**批次目录**：`/tmp/cu-retest/r15/b1/{scripts,logs,shots,metrics,frozen,html}`；R14 的 `scripts/`、`html/` 已复制到 `scripts/ref_r14/`、`html/ref_r14/` **仅作参考**，全部脚本按 R15 路径/端口/PID 重写，未直接运行旧脚本。

> status: 版本门 / 冻结 / 自检 / 环境核对 —— 全部通过，可开跑。

## 首屏：三组结果总表

| # | 组 | R14 对照 | R15 实测 | 样本量 | 分组耗时 | 是否达标 | 判定 |
|---|---|---|---|---|---|---|---|
| 1 | 默认 Chrome 无障碍树 + 按名点击 | 默认组 `web_ax_nodes/fields` **0/0**、按名 **0/9**、`role=TextField` 3/3 拒绝；带旗标对照 7 nodes / 5 fields、按名 9/9 | 冷读 3 次 **7 nodes / 5 fields 3/3**，首读墙钟 **P50 75.64 / P95 79.54 ms**；300 ms 复读 **P50 28.34 / P95 31.58 ms**；按名点击 **9/9**（`verified=true`、`via=ax_focus`、`activeElement` 分别 `to/subj/body`）；`role=TextField` **3/3 拒绝**（`ambiguous_control`）、地址栏误命中 **0**；预热 3 次 tree 均 7/5，热读 15 次 **P50 13.60 / P95 18.74 ms**，`web_ax_age_ms` 单调增不归零 | 冷 3 + 热 3 + 复跑冷 3 = 9 个实例、9 个驱动进程；read 54 次；按名 click 18 次；`role=TextField` 6 次 | **29 s**（冷 3 + 热 3）；冷读复跑 **16 s** | 目标 3/3 树、9/9 按名、热读无重复预热等待 → **全部达成** | **通过** |
| 2 | 导航额外等待 | A 原参数 P50 **260.85** / P95 281.79；B `navigation:true` P50 **316.97** / P95 330.8（B 慢 +56 ms）；早事件 0/0；命中 10/10 & 10/10 | 10 对交替：A P50 **267.20** / P95 **299.01**；B P50 **266.98** / P95 **277.70**；每对差值 P50 **+1.07 ms**（复跑 **−0.01 ms**）；早事件 A **1/10**、B **0/10**；命中 A **9/10**、B **10/10**；漏报 A **1**、B **0**；通知延迟 P50 40.8 / 40.8 ms | 10 对（20 帧）+ 复跑 10 对；另 Runtime 同形 3 次 | **55 s** ×2 轮 | R14 的 +56 ms 额外等待**已消失**（差值在噪声内）；B 无早事件、无漏报 | **通过**（A 组那 1 例早事件+漏报单列说明，见 §2.3） |
| 3 | `region_target` 入参防误用 | 四元框被 `flatMap` **静默丢弃**成 nil（无错误返回），仅按"无目标"继续 | 11 次请求 **11/11 符合预期**：`[x,y]`（含小数）与省略参数成功；四元框 / 负数 / >1000 / 布尔数组 **4/4 返回 `E_REGION_TARGET`** 且提示「需要整窗 0–1000 的 [x,y] 中心点」；每个错误后紧跟合法请求 **4/4 成功**，进程存活、连接未损 | 11 次 frame（只读） | **1 s**（不含 Chrome 起停） | 4 类误用全拒 + 4 次恢复全通 | **通过** |

判定口径：只用「通过 / 部分通过 / 失败 / 未验证 / 环境阻塞」。所有延迟均为**客户端发起到收到回执的实测墙钟**；组 2 的通知延迟用「页面变化时刻 → 事件接收墙钟」，不使用 `delta_ms`。

---

## 组 1 默认 Chrome 无障碍树与按名点击（本轮重点）

### 1.1 冷读 3 次（每次新 Chrome 进程 + 新 profile + 新驱动）

每次冷测流程固定：清理并确认 profile 目录不存在 → `open -na "Google Chrome" …` 起**新进程** → 等 CDP 就绪 → **仅用 CDP** `Page.navigate` 打开本地表单并等 `readyState=complete` + `#to` 存在 → `activate` 抬前台 → `winlist` 核窗口 → **新建驱动进程**（首个请求即 `read`，此前**没有** `get_app`/`focus`/`frame`/`read`/其它 AX 探针）→ `read full=true` → 300 ms 后复读。

| rep | pid | profile 起前已清空 | argv（省 `…/Google Chrome`） | 浏览器版本 | 前台 / 窗口身份 |
|---|---|---|---|---|---|
| 0 | 40173 | ✅ | `--user-data-dir=/tmp/cu-chrome-r15-c0 --no-first-run --no-default-browser-check --hide-crash-restore-bubble --remote-debugging-port=9345 --window-size=900,720 --window-position=40,60` | 159.0.8154.110 | front=Google Chrome，CGWindow 标题 `R15F-C0` @40,60 900×720 |
| 1 | 40238 | ✅ | 同上，`-c1` / 9345 | 159.0.8154.110 | `R15F-C1` @40,60 900×720 |
| 2 | 40295 | ✅ | 同上，`-c2` / 9345 | 159.0.8154.110 | `R15F-C2` @40,60 900×720 |

三份 argv 均**不含** `--force-renderer-accessibility`（见 `logs/g1_trees.txt` 原文）。

| rep | 首读墙钟 | `web_ax_nodes` | `web_ax_fields` | `web_ax_hint` | `web_ax_age_ms` | `retries` | `wait_ms` | `request_result` | 300 ms 复读墙钟 / 结果 |
|---|---|---|---|---|---|---|---|---|---|
| 0 | **75.64 ms** | **7** | **5** | `null` | 13 | 0 | 0 | -25208 | 28.34 ms / 7 & 5，age 343 |
| 1 | **79.97 ms** | **7** | **5** | `null` | 14 | 0 | 0 | -25208 | 25.01 ms / 7 & 5，age 346 |
| 2 | **75.51 ms** | **7** | **5** | `null` | 13 | 0 | 0 | -25208 | 31.94 ms / 7 & 5，age 350 |

复跑（第三次独立实例，`metrics/g1_cold_rerun1.json`，profile 起前 `rm -rf` 返回值记录为 `true`）：首读 73.18 / 80.34 / 76.89 ms，复读 28.23 / 28.14 / 35.47 ms，三次均 **7 nodes / 5 fields**。**三个独立批次共 6 次冷读全部有树**，且首读即命中，`retries=0`、`wait_ms=0`。

控件树（3/3 完全一致，`logs/g1_trees.txt` 原文）：

```
[6] TextField "地址和搜索栏"  value="…/r15-form.html?w=C0&t=cold0"
[10] WebArea "R15F-C0"
[11] TextField "收件人"   [12] TextField "主题"   [13] TextArea "正文"
[14] Button "发送"        [15] Button "普通按钮"  [16] TextArea "doc"
[17] TextField "idonly"
```

- `web_ax_age_ms` 12–14 ms（AX lease 刚签发）+ `retries=0` + `wait_ms=0` → **本轮默认组首读不需要任何额外等待**（任务书允许的"约 2 秒首启等待"没有被用掉；R14 的 0/0 现象未复现）。
- `web_ax_request_result = -25208`（`kAXErrorNotImplemented`）在**树完整可用**时也出现，说明该字段反映的是配额/系统属性请求结果，**不能当失败判据**；判据应是 `web_ax_nodes/fields` 与实际控件。
- `#idonly`（只有 HTML id、无 placeholder/aria-label/name）在默认树下以 `TextField "idonly"` 暴露 → **HTML id 可作为可访问名**，无需 `--force-renderer-accessibility` 也成立。

### 1.2 按名点击（不传 index）+ 只传 `role=TextField`

每次动作前都先 `read` 更新快照；判定要求**四者一致**：驱动 `ok=true`、`verified=true`、`via`、页面 `activeElement`（由 CDP 独立读取）等于期望 id。

| rep | 收件人 | 主题 | 正文 | 四者一致 |
|---|---|---|---|---|
| 0 | ok ✅ / verified ✅ / `ax_focus` / `""→to` | ok ✅ / verified ✅ / `ax_focus` / `to→subj` | ok ✅ / verified ✅ / `ax_focus` / `subj→body` | **3/3** |
| 1 | 同上 | 同上 | 同上 | **3/3** |
| 2 | 同上 | 同上 | 同上 | **3/3** |

复跑 3 次同为 9/9。合计 **18/18 四者一致**（主跑 9 + 复跑 9）。

只传 `role=TextField`（不给 name、不给 index）：**3/3 拒绝**，`code=ambiguous_control`，两种提示（"匹配到多个控件，未点击。请先 read 再指定 snapshot 和 index。" / "没有可唯一定位的网页输入框…未操作"）都与候选数一致，`target=null`，`activeElement` 保持 `body` 不变 —— **地址栏误命中 0 次**（R14 曾出现"命中地址栏"的静默误点，本轮默认组与对照均未复现）。

### 1.3 预热 3 次与热读连读（单列，不从总时间里扣）

另起默认实例（`/tmp/cu-chrome-r15-w`，pid **40354**，端口 9346；每次 rep 新建驱动、导航到新文档），`get_app` 显式指定该 pid，**每 200 ms 一次共 12 次**（`t_ms` 0/202/407/612 … 2042/2245），首次请求后约 2.5 s 执行 `read`，随后连读 5 次。

| rep | 12 次 `get_app` 墙钟（前 4 次 / 全部 P50） | 预热总墙钟 | `read@2.5s`（nodes/fields/墙钟/`age_ms`/`retries`/`wait_ms`） | 热读 5 次墙钟 | 热读 `age_ms` 序列 |
|---|---|---|---|---|---|
| 0 | 77.97 / 6.42 / 5.13 / 4.76 ms；P50 5.41 | **2253.1 ms** | **7 / 5** / 24.79 ms / **2452** / 0 / 0 | 15.48 / 14.52 / 10.02 / 24.13 / 12.29 | 2468 → 2530（单调增） |
| 1 | 73.22 / 8.73 / 3.58 / 8.07 ms | **2253.4 ms** | **7 / 5** / 33.53 ms / **2463** / 0 / 0 | 16.43 / 14.50 / 13.60 / 11.11 / 10.85 | 2481 → 2532 |
| 2 | 63.07 / 3.53 / 3.28 / 6.60 ms | **2249.7 ms** | **7 / 5** / 26.96 ms / **2467** / 0 / 0 | 12.19 / 14.55 / 15.67 / 12.95 / 11.32 | 2480 → 2535 |

- **第一个可用网页树出现时间**：预热首请求（`t≈0`）时 AX lease 已签发 —— 2.5 s 读到的 `age_ms` 2452/2463/2467 ≈ 该 rep 的预热总墙钟，说明树在**第一次 `get_app`** 就建立，无需等满 2.5 s。
- **热读 P50 / P95**：15 次 **13.60 / 18.74 ms**（min 10.02 / max 24.13）；`retries` 全 0、`wait_ms` 全 0 → **热读无重复预热等待**。
- `web_ax_age_ms` **始终单调增（2468→2535 等），从未回到 0** → 没有在热读时重建/重置 AX lease，"不再等一次冷启动"成立。
- 预热总耗时 **2250±2 ms/rep** 已单列，未在任何统计里扣除。

### 1.4 带旗标对照（只在默认组失败时才需要）

默认组 **3/3 有树、9/9 按名**，**未触发**对照组的启动条件，因此**没有**运行 `--force-renderer-accessibility` 实例（`metrics/g1.json: control = null`）。这是按任务书"若默认组失败，另起带旗标实例一次单列对照"执行的正常分支。

### 1.5 CDP 使用边界

CDP 仅用于：`Page.navigate` 设置页面、`Runtime.evaluate` 读 `document.readyState` / `document.activeElement` / `document.getElementById(...)` 做独立核查。**未使用** `Accessibility.enable`、`DOM.focus`、`Input.dispatch*`/`insertText`、未用脚本点击替代驱动（`grep` 检查 `scripts/g1.py|g2.py|g3.py|r15lib.py|cdp15.py` 除文档字符串外无任何命中）。所有焦点变化都由驱动的 `write action=click` 产生。

> status: 组 1 —— **通过**（默认实例 3/3 有树 + 复跑 3/3，按名 18/18 四者一致，`role=TextField` 3/3 拒绝、地址栏 0；热读 P50 13.60 / P95 18.74 ms，`age_ms` 不归零）。
> 最小复现：`G1_SECTIONS=cold G1_OUT=/tmp/cu-retest/r15/b1/metrics/g1_cold_rerun1.json python3 /tmp/cu-retest/r15/b1/scripts/g1.py`（冷读）；去掉 `G1_SECTIONS` 即跑冷+热全套。

---

## 组 2 导航额外等待

只复用 R14 G2 的**导航部分**（不重跑 finish 冷启动）。同一 Chrome 实例（`/tmp/cu-chrome-r15-g2`，端口 9355）、同一窗口（`window=0`）、同一夹具 `html/r15-sig.html`（页面自身无自动变化，只有 `window.g.paint()` 触发）。每对：CDP 导航到新文档 → `finish` 旧 run → 开新 run → 唯一 `observe_changes` 令牌 → 首帧 → **首帧响应满 2.0 s** 才由页面触发按钮变色 → 异步 JSONL 按令牌匹配。两个变量的**其余参数完全一致**（pid/run/window/regional/max_edge 相同），A 省略 `navigation`、B 传 `navigation=true`，顺序按 i 奇偶反转。

### 2.1 10 对交替（首跑 + 复跑）

| 组 | n | armed | capture | 首帧墙钟 min / **P50** / **P95** / max | 早事件 | 命中 | 漏报 | 通知延迟 P50 / P95 |
|---|---|---|---|---|---|---|---|---|
| A 原参数（首跑） | 10 | 10/10 | `stream` 10/10 | 247.24 / **267.20** / **299.01** / 319.94 | **1/10**（1 条） | 9/10 | **1** | 40.8 / 63.17 ms |
| B `navigation:true`（首跑） | 10 | 10/10 | `stream` 10/10 | 239.63 / **266.98** / **277.70** / 279.04 | **0/10** | **10/10** | **0** | 40.8 / 52.91 ms |
| A 原参数（复跑） | 10 | 10/10 | `stream` 10/10 | 247.12 / **262.54** / **300.85** / 312.10 | **1/10** | 9/10 | **1** | 39.8 / 64.8 ms |
| B `navigation:true`（复跑） | 10 | 10/10 | `stream` 10/10 | 256.88 / **266.06** / **282.14** / 283.04 | **0/10** | **10/10** | **0** | 56.3 / 68.75 ms |

每对差值（B − A，首跑）：−56.35、−4.01、+10.97、−2.81、+6.92、+4.95、+25.04、−10.36、−26.70、+16.29 → **P50 +1.07 ms / P95 +21.10 / mean −3.61**；复跑 P50 **−0.01 ms** / mean −0.48。逐对原始行见 `logs/g2_pairs.txt`。

**与 R14 对比**：R14 A/B 为 260.85 / 316.97 ms（B 慢 **+56.12 ms**，P95 281.79 / 330.8）；本轮 A/B 为 267.20 / 266.98（首跑）与 262.54 / 266.06（复跑），差值落在 ±1 ms 量级 —— **额外等待已不再计入首帧时间**，P95 也从 330.8 降到 277.7/282.14。R14 的"无早事件收益、但慢 56 ms"在 R15 变成"无额外代价、且无早事件"。

### 2.2 Runtime 同形请求（3 次，单列）

同形请求 = 与主样本同一个 `frame` op + 同一 run/令牌机制，追加 `navigation=true`、`wait_change=true`、`timeout_ms=1200`、`settle_ms=80`。

| k | 首帧墙钟 | `capture` | `waited_ms` | `seq` | 事件命中 | 早事件 | 通知延迟 |
|---|---|---|---|---|---|---|---|
| 0 | 265.57 ms | `stream_change` | **253** | 2 | ✅ | 0 | 44.6 ms |
| 1 | 249.72 ms | `stream_change` | **235** | 2 | ✅ | 0 | 41.0 ms |
| 2 | 264.30 ms | `stream_change` | **245** | 2 | ✅ | 0 | 46.3 ms |

3/3 落到 `stream_change`（等到的是"已变化"帧而不是超时帧），`waited_ms` 235–253 ms 在 `timeout_ms=1200` 预算内且未打满，说明 `wait_change` 是按真实变化早退、不是靠超时兜底；命中 3/3、早事件 0。（首跑同形 3 次为 254.96–263.86 ms、`stream_change` 3/3、命中 3/3、早事件 0。）

### 2.3 A 组那 1 例早事件 + 漏报（单列，不掩盖）

两次独立运行都在 **A（原参数）** 出现同一种现象，各 1 次：

- 事件形如 `{"observation": <本 rep 令牌>, "seq": 21, "baseline_seq": 2, "delta_ms": 810, "changed_cells": 101, "change_box": [750,63,938,117]}`；
- 到达时刻在"页面按钮变色"之前 **1218 ms**（复跑 −1123.9 ms），即首帧返回后约 0.8 s；
- 该 rep 随后的目标变化因此**没有**再收到事件 → 记为 1 次漏报（与早事件同一根因，不是两次独立故障）；
- 令牌正确（`observation` 等于本 rep 令牌，`baseline_seq=2` 对应本 run 首帧），**不是串台**；`change_box` 在窗口右上区域，与夹具按钮（左上 60,120）无关，符合"导航后页面自身补绘被当成变化"的特征。

结论口径：这是 **A 组（无 `navigation` 参数）在导航后没有 settle** 时的表现，与本轮改动的 B 组参数无关；B 组 20/20 次（首跑+复跑）既无早事件也无漏报。样本仅各 1 例，不据此给出强统计结论。

> status: 组 2 —— **通过**（B 组 10/10 命中、0 早事件、0 漏报，P50 266.98 / P95 277.70，与 A 差值 ±1 ms，R14 的 +56 ms 额外等待消失；Runtime 同形 3/3 `stream_change` 命中；A 组 1 例早事件+同根因漏报已单列）。
> 最小复现：`python3 /tmp/cu-retest/r15/b1/scripts/g2.py`（`G2_OUT=` 可另存批次文件）。

---

## 组 3 `region_target` 入参防误用

同一测试窗口（`/tmp/cu-chrome-r15-g3`，端口 9365，`r15-sig.html`，`window=0`）**只读取帧**，不做任何写入。每组先发合法请求建立 baseline，再依次打 4 类非法入参，**每个错误后立刻补一个合法请求**验证进程与连接没被打坏。

| # | 入参 | 期望 | 实际 | 返回码 / 提示 | 帧结果 | 墙钟 |
|---|---|---|---|---|---|---|
| 1 | `[500.0, 400.5]`（小数中心点） | 成功 | ✅ | — | `stream`，armed | 8.9 ms（baseline） |
| 2 | `[100,100,200,200]`（四元框） | `E_REGION_TARGET` | ✅ | `E_REGION_TARGET`：`region_target 需要整窗 0–1000 的 [x,y] 中心点，不能传四元框。` | 无帧 | — |
| 3 | `[700.25, 300.75]`（错误后恢复） | 成功 | ✅ | — | `stream`，15.54 ms | ✅ |
| 4 | `[-1, 500]`（负数） | `E_REGION_TARGET` | ✅ | 同 #2 提示 | 无帧 | — |
| 5 | `[700.25, 300.75]`（恢复） | 成功 | ✅ | — | `stream`，6.38 ms | ✅ |
| 6 | `[1500, 500]`（>1000） | `E_REGION_TARGET` | ✅ | 同 #2 提示 | 无帧 | — |
| 7 | `[700.25, 300.75]`（恢复） | 成功 | ✅ | — | `stream`，5.58 ms | ✅ |
| 8 | `[true, false]`（布尔数组） | `E_REGION_TARGET` | ✅ | 同 #2 提示 | 无帧 | — |
| 9 | `[700.25, 300.75]`（恢复） | 成功 | ✅ | — | `stream`，14.93 ms | ✅ |
| 10 | 省略 `region_target` | 成功 | ✅ | — | `stream`，8.32 ms | ✅ |
| 11 | `[123.5, 987.25]`（小数中心点） | 成功 | ✅ | — | `stream`，8.80 ms | ✅ |

汇总：**11/11 符合预期**（`summary.pass=11`，`fail=[]`）；4 类误用全部返回 `E_REGION_TARGET` 且提示明确写"整窗 0–1000 的 [x,y] 中心点"（**不再静默丢弃**，对比 R14：四元框被 `flatMap` 变成 nil 后按"无目标"继续、无任何错误）；4 次错误后恢复 **4/4 成功**，`status` 仍 `ok`，同一驱动进程与 CDP 连接未断。

> status: 组 3 —— **通过**（合法点/省略 4/4 成功，误用 4/4 `E_REGION_TARGET`，恢复 4/4，进程与连接存活）。
> 最小复现：`python3 /tmp/cu-retest/r15/b1/scripts/g3.py`。

---

## 过程异常与最小复现（本轮脚本侧，不涉及驱动缺陷）

1. **首轮冷读全组误判为"网页树缺失"（已作废，证据保留）**：第一版脚本用 `pages()[0]` 取 CDP target，`/json` 的第一个条目是扩展的 `background_page`，于是导航打在后台页上；结果窗口仍停在 `chrome://newtab`，驱动读到的 `WebArea "新标签页"`（11 nodes / 1 field），按名点击 0/9 —— **形似"默认模式无树"，实为脚本导航错目标**。作废证据：`metrics/g1_invalid_ntp.json`（含 `goto_log`），`logs/g1_cold*.stdout.jsonl` 中被覆盖前的响应不再保留。修正：只挑 `type=page` 且 URL 匹配、并校验 `location.href`。
2. **`open --args <url>?a=b` 会被百分号编码**：把 `r15-form.html?w=C0&t=cold0` 传成命令行参数后，Chrome 实际加载 `r15-form.html%3Fw=C0&t=cold0`（文件名里带 `%3F`），页面永远不 ready。修正：**不用**命令行传 URL，一律 CDP `Page.navigate`（仍在校验范围内）。
3. **URL 缺 scheme**：`FORM` 一度拼成 `/tmp/.../r15-form.html`，`Page.navigate` 返回 `-32000 Cannot navigate to invalid URL`（`logs` 内 `navs` 逐次记录 18 次同样报错）。修正：`file://` 前缀。
4. **profile 清空与 Chrome 退出竞态**：`pkill` 后立刻 `rm -rf` 会残留文件（`rm: Directory not empty`），第一次冷跑因此在"有残留的 profile"上启动，`metrics/g1_run4_leftover_profile.json` 单独留档；最终口径改为"`pkill` → 等进程消失 → `rm -rf` → 记录返回值 `true`"，`metrics/g1_cold_rerun1.json` 三 rep 均为 `profile_clean_at_launch=true`，且结果与主跑一致（7/5、9/9）。
5. **AppleScript 仍不能指定 Chrome 实例**：冷测串行进行且开测前确保同类实例唯一；预热实例在对照组前先关闭，避免 `activate` 命中错进程。

失败截图说明：上述 1–4 均为脚本/启动时序问题，窗口当时显示的是新标签页或空页，没有产生可判读的失败画面，故以 `metrics/*.json`（含请求/响应原文与 `goto_log`）与 `logs/*.stdout.jsonl` 作为原始证据；能体现"失败态"的截图不存在于本轮。

## 清理

只结束本轮自启的进程与临时 profile：各段 `S.close()` 退出常驻驱动（`pgrep -f laji-cu` 为空）、`pkill -f user-data-dir=/tmp/cu-chrome-r15` 关掉 9345/9346/9365 全部测试实例，端口 9345/9346/9365 已释放；临时 profile（`/tmp/cu-chrome-r15-c0|c1|c2|w|ctl|g2|g3`）已删除。**证据目录 `/tmp/cu-retest/r15/b1/` 全量保留**。未改业务代码、未重编译、未 commit/push、未碰现有浏览器/真实邮件/账户/文档。

## 证据索引（绝对路径）

| 内容 | 路径 |
|---|---|
| 报告 | `/Users/lucongming/workspace/aha/laji/docs/internal/computer-use/cu-retest-round15-2026-12-21.md` |
| 证据根 | `/tmp/cu-retest/r15/b1/` |
| 冻结驱动 | `/tmp/cu-retest/r15/b1/frozen/laji-cu`（md5 `99abdb8fb8be4764f3967b71d5d7b833`，`laji-cu.bin` 副本 IDENTICAL） |
| 自检日志 | `logs/selftest_headless_queue.log`、`logs/selftest_control.log`、`logs/guard.log` |
| 组 1 指标 | `metrics/g1.json`（冷 3 + 热 3，`control=null`）、`metrics/g1_cold_rerun1.json`（第三次独立冷读 + profile 清洁证明） |
| 组 1 逐次树/点击 | `logs/g1_trees.txt`、`logs/g1_cold{0,1,2,warm0,warm1,warm2}.stdout.jsonl` |
| 组 1 截图 | `shots/g1_cold0.png`、`shots/g1_cold1.png`、`shots/g1_cold2.png`（第三次冷跑的桌面态）；`shots/g1_control_stale_from_invalid_run.png` 为作废首轮遗留，**不作证据** |
| 组 2 指标 | `metrics/g2.json`（首跑）、`metrics/g2_rerun1.json`（复跑） |
| 组 2 逐对记录 | `logs/g2_pairs.txt`、`logs/g2.stdout.jsonl` |
| 组 3 指标 | `metrics/g3.json`、`logs/g3_steps.txt`、`logs/g3.stdout.jsonl` |
| 过程异常留档 | `metrics/g1_invalid_ntp.json`、`metrics/g1_run4_leftover_profile.json` |
| 脚本 | `scripts/r15lib.py`、`driver15.py`、`cdp15.py`、`g1.py`、`g2.py`、`g3.py`、`winlist`(Swift 编译产物) |
| 夹具 | `html/r15-form.html`、`html/r15-sig.html`；R14 参考副本 `html/ref_r14/`、`scripts/ref_r14/` |
