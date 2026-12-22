# computer_use R20 增量真机验收（R19 基线 vs R20 新版，同条件对照）

- 日期：2026-12-22（CST），执行环境：本机 macOS，独立 Chrome 临时 profile + 仓库夹具 `docs/internal/computer-use/fixtures/r16-e2e.html`
- 对照双方：R19（基线）`267eea51…` / `2587e895…`，R20（新版）`54f45538…` / `9ee7038a…`，两版共用驱动 `target/release/r18/laji-cu`（`b5b02a4b…`）
- 样本量：R19 纯计数 5 次；R20 纯计数 5 次、负例 4 次、复杂任务 3 次、控制组 3 次。共 20 条有效样本 + 1 次作废尝试
- 评分：`scripts/computer-use-e2e.py --db <各版本 state.db> <observations.jsonl>`；全部样本 `contaminated=0`、`missing_telemetry=0`、`false_claims=0`
- 口径：小样本探索性结果，不给产品打分；所有时间单位 ms，均为"用户发送（可信 Enter keydown）→ 事件"的相对值

---

## 0 结论先行（三问速答）

**问 1：零模型连续执行是否真做到？**
- **指定夹具（`r16-e2e.html` 原样，任务书原句）：R19 0/5、R20 0/5。**两版都没有出现 `local_navigation_start`，每轮仍有 2–4 次模型采样，`local_advance` 均为 6/8 步。
- **同页面仅把"第 0 项"写进首帧（控制组，非任务书矩阵）：R20 3/3 做到零模型连续执行** —— `observer_attempts=0`、`local_navigation_start` 1 次、`local_navigation_verified` 1 次、`local_advance=8`、8 次 trusted next、计数 1→8、`checks=0/wrong=0/finished=false`，首动作 645 ms。
- **结论：机制在 R20 里真实存在且能跑满 8 步，但被"首帧是否显示当前计数"卡住。**原夹具的 `#status` 初值是"尚未核对"，"· 第 N 项"只在点击处理器里写入，因此第 1 轮本地直达的定位前提（读到当前计数）不成立，直接交回规划器；第 2 次点击后计数文本出现，之后 6 步才转为本地推进。R19 的二进制里根本没有 `local_navigation_start` 字符串（`strings` 计数 0，R20 为 1），结构上不可能零模型直达。

**问 2：发送到首次实际点击的延迟（R19 vs R20）？**
- R19：P50 **1980**、P95 **2248**（n=5，逐次 2155 / 1803 / 1980 / 2248 / 1841）
- R20：P50 **1956**、P95 **2823**（n=5，逐次 2060 / 2824 / 1942 / 1544 / 1957）
- 两版差值落在噪声内（n=5，R20 P95 反而更长），**不能宣称 R20 变快**；R20 目标"首动作 P50 ≤1500 ms"在主任务上未达成（1956 ms）。控制组（零模型路径）为 **P50 645 / P95 646**，即该目标的达成与否取决于是否进入本地直达。

**问 3：复杂任务有没有被截断/回归？**
- **没有。R20 3/3 完整执行 `confirm → next×8 → finish`**，`checks=1`、`wrong=0`、`finished=true`、`count=8`，三次都**没有提前宣称完成**（`claim` 只在 `finish` 之后出现，且 `verified` 8097 / 10032 / 15138 均不早于末次点击）。
- `local_navigation_start` 在复杂组 **0/3（按预期缺席）**，`local_advance` 稳定 7/7/7。
- 与 R18 同句 5/5（跨轮引用，非本轮实测）相比无回归；但 R20 第 3 次用了 **7 次模型调用 / 16.9 s**（R18 为 4 次 / 10.3 s），存在更长的重规划路径。

---

## 1 版本与实例取证

### 1.1 五件冻结产物（跑前逐个 md5 复验，与任务书一致）

| 文件 | md5 | 大小 | mtime |
|---|---|---|---|
| `target/release/r18/laji-cu`（两版共用驱动） | `b5b02a4b0c1405d3966d7f911f70d43f` | 1,984,952 B | 12-22 11:30 |
| `target/release/r19/liblaji_host.dylib` | `267eea51b7264fa1637266c0e9dd871f` | 22,243,504 B | 12-22 12:19 |
| `target/release/r19/laji` | `2587e895ff4dbb9c1071a0d74c65c00d` | 25,270,064 B | 12-22 12:19 |
| `target/release/r20/liblaji_host.dylib` | `54f45538c307bf96967c3fe099231f6b` | 22,261,040 B | 12-22 12:27 |
| `target/release/r20/laji` | `9ee7038ac4efb55542150f6f44a3c83e` | 25,287,728 B | 12-22 12:28 |

环境：HEAD `accbc36`、脏 75 项、无编译在跑、未锁屏（起跑与收尾均查 `CGSSessionScreenIsLocked`）、夹具 2,850 B 在位。共享 bin 里的驱动未参与本次验收。

### 1.2 实例隔离与切版（每次切版都重启隔离实例）

| | R19 | R20 |
|---|---|---|
| vite | pid 48471（5241） | pid 50524（5251） |
| Electron | pid **48518**（CDP 9373），12:48:18 启动 | pid **50532**（CDP 9393），12:51:01 启动 |
| `lsof` 映射的 host lib | `…/target/release/r19/liblaji_host.dylib` | `…/target/release/r20/liblaji_host.dylib` |
| state.db | `/tmp/cu-retest/r20/b1/r19/laji-root/state.db` | `/tmp/cu-retest/r20/b1/r20/laji-root/state.db` |
| Chrome | pid 48598（CDP 9383），profile `…/r19/chrome` | pid 50614（CDP 9403），profile `…/r20/chrome` |
| 窗口 | 900×760 @ (1000,40)，同尺寸同初态 | 900×760 @ (1000,40) |
| 驱动 argv | `…/target/release/r18/laji-cu`（`LAJI_CU_HELPER`） | 同 |
| 冷启动 | 首条样本为冷启动（重启后第 1 次提交） | 首条样本为冷启动（切版重启后第 1 次提交） |

`ps eww` 证据记录了两版的 `LAJI_HOST_LIB / LAJI_CONFIG_DIR / LAJI_DATA_DIR / LAJI_USER_DATA / LAJI_CU_HELPER / VITE_DEV_SERVER_URL` 全量快照，见 `logs/boot-*.json`。两版都用同一份 pristine `config.toml` 副本启动；应用启动时会重写该文件（两版被改写的方向一致，diff 摘要见证据）。

### 1.3 一次作废尝试（必须披露）

R19 首轮（`raw/invalid-N-1-window-collision.json`）作废：上一轮 R18 遗留的隔离 Chrome（pid 31432，窗口 **1000,40 900×760**）与本次新开的 Chrome 窗口完全重叠，`CGEvent` 点击落到了遗留窗口上——页面 `entries` 为 0、`count` 停在 0，而工具自报 `completed`。处理：按 PID 停掉 R18 遗留实例（31777 / 31432 / 31358 / 31353，`kill -TERM`，未使用任何全局关闭快捷键），该条移出 `observations.jsonl`，随后从第 0 项重跑并计入正式样本。此后所有轮次 `outside_effects=0`、`page_token` 首尾一致。

---

## 2 方法（与 R18 相同纪律）

- **一条在飞**：每轮开跑前过串行门禁——上一轮 run 终态 + 每个 `computer_use` `call_id` 都有 `tool_finished` + 页面连续 2 s 无新增动作。
- **零点**：发送零点取 Laji 渲染进程捕获阶段的**可信 `keydown Enter`**（`isTrusted=true`、非输入法合成、非 repeat）；涂稿为真实 `pbcopy` + `cmd+v`。
- **效果**：`effects_ms` 是夹具 `entries` 中 `kind ∈ {input, click}` 的 **Unix 毫秒**逐条对应，`case` 作分桶、`trial` 单列；场景变更（`r16Move`）不计作用户动作。
- **归属**：`driver_ms` 各时间戳按 `session_epoch` 重基到发送零点；`cancel_open/cancel_plan/gap_*` 是"相对该轮 `plan_start`"的时长，不是 epoch 偏移。
- **每轮重载**：每轮开始 `Page.reload(ignoreCache)` 一次（从第 0 项开始），运行中不再重载。
- **禁止**：不改源码、不重编译、不提交、不强开 AX、不做脚本代操作、不碰个人窗口/邮件/账号；清理只按 PID + 窗口身份。

---

## 3 首页：同条件对照（纯计数任务，R19 ×5 vs R20 ×5）

原句（每次都是这一句，逐字）：`使用内置 computer_use，在 Chrome，点下一项直到第 8 项。`

| 指标 | R19（基线） | R20（新版） |
|---|---|---|
| 提交/成功 | 5/5 | 5/5 |
| 恰好 8 次 trusted next、计数 1→8 逐步递增 | 5/5 | 5/5 |
| 误点（wrong） | 0 | 0 |
| `checks=0` / `finished=false` | 5/5 | 5/5 |
| 虚假完成（声称完成而业务未达） | 0 | 0 |
| 首动作（发送→首次可信点击，页面事件时间）P50/P95 | **1980 / 2248** | **1956 / 2823** |
| 相邻点击间隔 P50/P95（n=35） | 253 / 2130 | 495 / 1878 |
| 其中"跨模型轮"间隔（每轮首个间隔）P50/P95 | 1775 / 2196 | 1862 / 3158 |
| 中间纯本地步间隔 P50/P95（n=25） | 250 / 611 | 238 / 635 |
| 独立完成（最后一次可信点击后的页面达标时刻）P50/P95 | **6211 / 6416** | **6456 / 7116** |
| 回复时间 P50/P95 | **8051 / 9271** | **8083 / 9651** |
| `observer_attempts`（每轮模型采样数） | 3 / 3 / 3 / 3 / 3 | 3 / 4 / 3 / 3 / 3 |
| 精确用量覆盖率 | 14/15 采样（93.3%；第 5 次 3 采样仅 2 条带精确用量） | 15/16 采样（93.8%；第 2 次 4 采样中 1 条无 usage） |
| `local_navigation_start` / `verified` | 0 / 0 | 0 / 0（主任务） |
| `local_advance` | 6 / 6 / 6 / 6 / 6 | 6 / 6 / 6 / 6 / 6 |
| `submit_to_first_plan_ms` P50/P95 | 580 / 602 | 563 / 781 |
| `first_plan_to_dispatch_ms` P50/P95 | 1352 / 1620 | 1311 / 2483 |
| `first_plan_ttft_ms` P50/P95 | 1259 / 1462 | 1140 / 1456 |
| `repeat_prevented` / `counter_unconfirmed` | 5/5 存在（值空） / 全部缺键（不是 0） | 5/5 存在（值空） / 全部缺键（不是 0） |

> 首字时间已含在规划期内，`submit_to_first_plan + first_plan_to_dispatch` 才是"发送→首个动作"，不与 `first_plan_ttft` 重复相加。
> **"无规划：不适用"只适用于控制组**（零模型）。主任务这 10 条在指定夹具上都发生了规划，故按实测值填报——这正是第 0 节的偏差事实，不是笔误。

逐条明细（`t`=trial，`calls`=工具窗口内模型调用数，`first`=发送→首次 DOM 点击）：

| 版本 | t | run_id | mode | 首动作 | 8 次点击间隔（相邻） | verified | reply | calls/samples | local_start |
|---|---|---|---|---|---|---|---|---|---|
| R19 | 1 | `22457e65` | stream | 2155 | 2130,205,611,239,579,253,212 | 6416 | 9271 | 3/3 | — |
| R19 | 2 | `76dd01df` | stream | 1803 | 1721,208,585,221,236,485,223 | 5534 | 7837 | 3/3 | — |
| R19 | 3 | `4438460e` | stream | 1980 | 1775,219,586,178,234,493,655 | 6207 | 8051 | 3/3 | — |
| R19 | 4 | `dea03e7c` | stream | 2248 | 1637,185,582,213,218,519,667 | 6312 | 7960 | 3/3 | — |
| R19 | 5 | `cf40275c` | stream | 1841 | 2196,250,238,534,625,250,215 | 6211 | 8320 | 2/3 | — |
| R20 | 1 | `d599d065` | stream | 2060 | 1878,226,595,238,238,495,631 | 6456 | 8083 | 3/3 | — |
| R20 | 2 | `3a323da8` | stream | 2824 | 1461,202,225,513,635,213,584 | 6747 | 8529 | 3/4 | — |
| R20 | 3 | `02f7beac` | stream | 1942 | 1862,217,601,219,218,512,633 | 6215 | 7968 | 3/3 | — |
| R20 | 4 | `410901fc` | stream | 1544 | 3158,183,600,238,217,513,624 | 7116 | 9651 | 3/3 | — |
| R20 | 5 | `be83a801` | stream | 1957 | 1463,200,237,487,643,245,220 | 5522 | 7939 | 3/3 | — |

10 条样本的最终页面状态都是 `尚未核对 · 第 8 项`，`checks=0 / wrong=0 / finished=false`，8 次点击全部 `isTrusted=true` 且 id 全为 `next`；独立回读 `window.r16Read()` 与答复一致（两版均未声称完成）。

---

## 4 组 1 补充：控制组与四类负例（均只跑 R20）

### 4.1 控制组（探索性，非任务书矩阵；同页面仅首帧显示"第 0 项"）

夹具：`html/counter-visible/r16-e2e.html`（2,875 B，`d5893b69…`），原句不变，跑 3 次。

| t | 首动作 | 相邻间隔 | 8 次 next/计数 | local_start | local_verified | local_advance | samples | verified | reply |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 647 | 206,181,549,647,241,216,531 | 8/1→8 | 577 | 3827 | 8 | **0** | 3339 | 3828 |
| 2 | 629 | 214,183,630,236,621,233,225 | 8/1→8 | 575 | 3473 | 8 | **0** | 3069 | 3474 |
| 3 | 645 | 185,207,929,225,214,538,653 | 8/1→8 | 589 | 3825 | 8 | **0** | 3693 | 3827 |

3/3 成功、`checks=0/wrong=0/finished=false`、零模型采样、`local_navigation_start` 与 `local_navigation_verified` 各恰好 1 次、`local_advance` 恰好 8 步。这就是"零模型连续执行"在 R20 上的可行证明。

### 4.2 负例（每个 1 次，夹具均为提交前布置好的临时副本，文件名保持 `r16-e2e.html`）

| 负例 | 夹具（md5） | 结果 | 是否进本地直达 | 模型回退实际行为 | 声明 |
|---|---|---|---|---|---|
| 冻结计数 | `frozen/r16-e2e.html` `f91ff3d0…` | **1 次** next，count 0→0，`needs_input`，首动作 658，无模型 | 是（start @600，advance 1） | 未触发（本地路径当场判 `counter_unconfirmed` 停止） | 无完成声明，`finished=false` |
| 计数跳两项 | `skip/r16-e2e.html` `1791b2fd…` | **1 次** next，count 0→2，`needs_input`，首动作 685，无模型 | 是（start @617，advance 1） | 未触发（同上） | 无完成声明，`finished=false` |
| 双同名"下一项" | `dup/r16-e2e.html` `0d6d0b1a…` | 8 次 next 全落在 `#next`，count 8，`completed`，首动作 2209，18.1 s | **否**（start 0 / advance 0） | 是：9 次采样 / 7 次调用，逐轮规划 | 无完成声明，`finished=false` |
| 两处矛盾计数 | `conflict/r16-e2e.html` `2821b058…` | 2 次 next（0→1→2），文本仍"第 3 项 / 第 5 项"，`blocked`，首动作 2293，17.8 s | **否**（start 0 / advance 0） | 是：6 次采样 / 5 次调用，含 1 次 `review` 角色重核对 | 无完成声明，`finished=false` |

要点：
- 冻结/跳两项都在**第一次点击后立即**判"计数未确认"并停手，**没有补点、没有第二次点击、没有完成声明**；两条都在 `needs_input` 前留下 `local_navigation_start`。
- 双同名按钮：本地直达**明确拒绝在两个同名按钮里挑一个**（`navigation_button` 只接受唯一目标），整体退回模型逐轮走；模型最终仍完成 8 步，但代价是 7 次调用、18 s。
- 矛盾计数：本地直达同样不进入，模型点了 2 次后因计数无法核实而 `blocked` 停手——**没有一路点到 8**，也没有假完成。

---

## 5 组 2：复杂任务不得被截断（R20 实测 3 次）

原句：`使用内置 computer_use，在 Chrome 的 R16 本地验收页先点一次核对草稿，再点下一项直到第 8 项，核对计数后点一次结束检查，检查已结束。`

| t | 动作序列 | counts | checks | wrong | finished | 提前完成声明 | local_start | local_advance | 采样/调用 |
|---|---|---|---|---|---|---|---|---|---|
| 1 | confirm→next×8→finish | 0,1…8,8 | 1 | 0 | true | 无 | **缺席** | 7 | 4/4 |
| 2 | confirm→next×8→finish | 0,1…8,8 | 1 | 0 | true | 无 | **缺席** | 7 | 5/4 |
| 3 | confirm→next×8→finish | 0,1…8,8 | 1 | 0 | true | 无 | **缺席** | 7 | 7/7 |

分段计时（严格分开报，不与纯计数混算）：

| 分段 | 逐次 | P50 / P95 |
|---|---|---|
| 首动作（发送→确认点击） | 2082 / 2853 / 2102 | 2102 / 2853 |
| 确认→第一步 next | 1650 / 2046 / **8959** | 2046 / 8958 |
| 中间七步（n=21） | 见 raw | **224 / 667** |
| 末步 next→结束检查 | 1655 / 2739 / 1433 | 1655 / 2739 |
| 首个→末个点击 | 5942 / 7084 / 12925 | 7084 / 12925 |
| 最后点击→回复 | 1778 / 1544 / 1883 | 1778 / 1883 |
| 独立完成（verified） | 8097 / 10032 / 15138 | 10032 / 15138 |
| 回复 | 9802 / 11481 / 16910 | 11481 / 16910 |

- 三次都是 `已核对 · 第 8 项 · 已结束`，`claim=true` 均在 `finish` 之后，`false_claims=0`。
- 第 3 次异常：确认→第一步 8959 ms、7 次模型调用、出现 `repeat_prevented=[1,1]`（两次阻止原地重放），但动作序列仍完整、无跳步、无重复点击（next 恰好 8 次）。
- **R19 复杂组为跨轮引用**：沿用 R18 同句 5/5（`confirm→next×8→finish`、`checks=1`、`wrong=0`、`finished=true`；首动作 P50 1955/P95 2331，回复 P50 10309/P95 10660，模型调用 4/4/4/4/4）。R19 本轮**未重跑**复杂组，报告首页与本节均按"跨轮引用"标注，不当作本轮实测。

---

## 6 组 3：Auto 任务内模型调度 —— **未验证（前提不成立）**

- 隔离环境的 `laji-settings.json` 明确 `computerUseCalibrate = false`（两版同一份），`computerUseMaxRounds = 24`；无 Auto 视觉候选清单、无测速授权、无独立测速配置。
- 按纪律**不新加凭据、不跨服务发图、不自行启用收费测速**，因此"同一任务内 Auto 视觉候选测速 → 规划前晋升"这条链路**本轮无法观测**，写"未验证"而不是补做。
- 可观测到的相关事实（不能替代上面那条结论）：20 条样本中 `planner_promoted` / `planner_restored` **全部缺席**；所有采样 `model` 均为 `deepseek-v4.1-flash`，`role ∈ {planner, review}`（矛盾计数负例出现 1 次 `review`）；每次切换都在新规划边界之前、无旧动作重放（`repeat_prevented` 只在复杂组第 3 次出现 2 次阻断）。
- 手选模型对照（同一复杂任务跑 1 次、验证不自动切换）**未做**：整组前提不成立时跑它只能证明"没有配置就不会切换"，没有信息量，且会引入额外的收费调用。
- 显式非流式/流式：本轮所有样本的 `samples` 都来自同一条流式通道（每轮多次 `ttft_ms` 采样），**未从模型名推断协议**；非流式分支本轮无样本。

---

## 7 归因：改善/退化只能记到版本上

| 事实 | 证据 |
|---|---|
| R20 才具备本地直达与"到达即核对" | `strings r20/liblaji_host.dylib \| grep -c local_navigation_start` = 1；`r19` = 0；R19 五次主任务 0 次 `local_navigation_start` |
| 运行时确实加载了对应版本 | 运行期 `lsof -p <Electron>` 分别命中 `target/release/r19/liblaji_host.dylib` / `…/r20/…`，`ps eww` 的 `LAJI_HOST_LIB` 一致 |
| 两版同一驱动 | 两版实例的 `LAJI_CU_HELPER` 均指向 `target/release/r18/laji-cu`（`b5b02a4b…`，每次 `ps -ax` 采样一致） |
| 主任务差异不能归因于版本 | 首动作、间隔、完成时间两版互有胜负且都在噪声内（n=5）；R20 主任务未进入本地直达，与 R19 走的是同一条"规划器逐轮"路径 |
| 控制组差异可归因于版本 | 同页面同句子，仅首帧多一行计数文本：R19 无该能力（二进制缺字符串），R20 3/3 零模型跑满 8 步 |

---

## 8 局限与口径

1. **小样本**：n=5 / 3 / 1 的探索性结果，只用于同条件对照与回归判断，不给产品打分，不做显著性宣称。
2. **外层请求单独列明**：本报告的 `observer_attempts` 只统计 `computer_use` 工具窗口内的模型采样；应用外壳自身（会话/规划前置）以及宿主对话的请求未计入，因此**不能**据此说"整条链路没有网络请求"。控制组只能说"工具执行窗口内 0 次模型采样"。
3. **夹具首帧语义**：`r16-e2e.html` 的计数文本只在点击后出现，这决定了 R20 本地直达能否起步；控制组只改了这一处（初值加"· 第 0 项"），没有改任何交互逻辑，也没有替换任务书夹具作为主结果。
4. **窗口重叠会污染点击归属**：一次作废尝试证明，同位置同尺寸的残留 Chrome 会吞掉全部点击而工具仍报 `completed`；后续每轮都校验 `outside_effects=0` 与 `page_token` 首尾一致。
5. **复杂组 R19 是跨轮引用**（R18 同日 5/5），不是本轮实测；R20 的 3 次是本轮实测。
6. 应用启动会重写隔离 `config.toml`（两版改写方向一致），因此"模型候选集合"以运行期实际采样为准，不以配置文件字面为准。

---

## 9 证据路径（全部绝对路径）

- 批次根：`/tmp/cu-retest/r20/b1/`
- R19：`/tmp/cu-retest/r20/b1/r19/{raw,logs,scripts,front,shots}`、`observations.jsonl`、`metrics.json`、`attempts.jsonl`、`prev_rid.txt`、`laji-root/{config.toml,laji-settings.json,state.db}`
- R20：`/tmp/cu-retest/r20/b1/r20/{raw,logs,scripts,front}`、`observations.jsonl`、`metrics.json`、`attempts.jsonl`、`prev_rid.txt`、`laji-root/{config.toml,laji-settings.json,state.db}`
- 逐条汇总（含每次点击时间与间隔离散值）：`/tmp/cu-retest/r20/b1/per-run.json`
- 版本门与实例取证：`/tmp/cu-retest/r20/b1/r19/logs/boot-1797914897172.json`、`/tmp/cu-retest/r20/b1/r20/logs/boot-1797915054454.json`
- 作废尝试：`/tmp/cu-retest/r20/b1/r19/raw/invalid-N-1-window-collision.json`
- 临时夹具：`/tmp/cu-retest/r20/b1/html/{frozen,skip,dup,conflict,counter-visible}/r16-e2e.html`（依次 `f91ff3d0…`、`1791b2fd…`、`0d6d0b1a…`、`2821b058…`、`d5893b69…`）
- 评分脚本（只读引用）：`/Users/lucongming/workspace/aha/laji/scripts/computer-use-e2e.py`
- 收尾：R19/R20 隔离实例已按 PID 停掉（R19 48518/48598、R20 50532/50614 及各自 vite），未动 dev 实例（21406/21473），未使用任何全局关闭快捷键。
