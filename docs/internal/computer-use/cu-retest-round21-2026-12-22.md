# R21 增量真机验收（2026-12-22）

> 对象：`target/release/r21/` 三件冻结产物（宿主 dylib + 应用二进制 + 新驱动 `laji-cu`）。
> 方式：沿用 R20 的真实聊天发送 harness（可信 Enter 为发送零点）、串行门禁与只按 PID 清理纪律；CDP 仅用于布置夹具与核查，全程无脚本点击/聚焦/代输入。
> 证据：`/tmp/cu-retest/r21/b1/`（本机隔离实例，端口 9413/9423/5261），跨版本对照：`/tmp/cu-retest/r21/ctl/`。

## 0. 结论摘要（四问直答）

**① 原版首屏没有计数时能否安全直达？——不能，0/5。**
原版 `r16-e2e.html` 连跑 5 次，每次都停在 `blocked`：0 次可信 DOM 点击、`count` 停在 0、`checks=0`、`wrong=0`、`finished=false`，584 / 588 / 602 / 581 / 580 ms（P50 584 / P95 602 ms）就交回，回复文案为“无法确认连续操作的目标或回执，已停止，未自动补点。”。五个事件的实际计数：

| 事件 | 原版 5 次 | 说明 |
|---|---|---|
| `local_navigation_start` | 5/5，各 1 次 | 进了本地直达，但只到“派发前” |
| `first_position_requested` | 0/5 | **键缺失**（不是空数组），从未请求首项位置 |
| `first_position_verified` | 0/5 | 键缺失 |
| `local_navigation_verified` | 0/5 | 键缺失 |
| `local_advance` | 0（长度 0 的数组） | 无任何本地推进 |

所以它是“安全”的（零点击、零虚假完成、零模型回退、`outside_effects=0`、`page_token` 首尾一致），但不是“直达”，也不是任务书设想的“退回模型继续”——本地路径失败后直接 `blocked`，没有再起规划器。

**② 首动作相对 R20 的 1956 / 2823 ms 变成多少？——不成立，没有产生首动作。**
原版 5 次全部 0 点击，按口径不记 0 ms，记“无可信点击（n=0，不入 P50 分母）；失败时刻 580–602 ms”。对照“首屏可见第 0 项”2 次同样 0 点击（`blocked`，614/580 ms）；只有“首屏可见第 8 项”1 次成功：566 ms 应答、`navigation_already_at_target` 1 次、零点击、答案正确。

**③ 复杂任务首段 8958 ms 长尾有没有收敛？——没有复现，但不是收敛，是提前被掐断。**
5 次全部在第 3 个动作处 `blocked`：只完成 `confirm → next` 两次点击（`count=1`、`checks=1`、`wrong=0`、`finished=false`），`next×7 / finish` 从未发出。首动作 P50 1852 / P95 2137 ms；确认→首次前进 1612–2645 ms；回复 P50 3990 / P95 4544 ms——数字比 R20 的 8958 ms 好看，是因为任务在第 4 秒就死了，不能算“空转收敛”。

**④ 五种失败形态是否都停在零点击或 1 次点击？——是“零点击”，但 3 个隐藏计数变体没走到规定的“1 次 next + counter_unconfirmed”。**

| 变体 | 结果 | 像素级效果 |
|---|---|---|
| 双同名“下一项”（无计数文本） | `navigation_refused` 1 次、`needs_input` | 零点击 ✓ |
| 两个冲突计数（第 3 项 / 第 5 项） | `navigation_refused` 1 次、`needs_input` | 零点击 ✓ |
| 只显示 “3/8” | `navigation_refused` 1 次、`needs_input` | 零点击 ✓ |
| 隐藏初值→点击后显示“第 0 项” | `blocked` | 零点击（规定是 1 次 next）✗ |
| 隐藏初值→点击后显示“第 2 项” | `blocked` | 零点击 ✗ |
| 隐藏初值→继续隐藏 | `blocked` | 零点击 ✗ |
| 双 Chrome 同 bundle 同几何、不指定 PID | `ambiguous_window` 1 次（22 ms）、`needs_input`、明确询问目标 | 两页零点击 ✓ |

三个拒绝型与 `ambiguous_window` 全部满足“零点击 + 无模型回退 + 无完成声明”；三个隐藏计数变体虽也零点击、无完成声明、无重试，但 `counter_unconfirmed` **键缺失**，没达到“点 1 次 next 再判计数不可核”的规格。

**虚假完成 0 例**：21 个协议样本中 `claimed_done=true` 的数量为 0；也没有出现“页面零效果却宣称成功”，唯一成功样本（可见第 8 项）页面本就在目标位、答复正确。

## 1. 版本门与环境

| 项 | 值 |
|---|---|
| 宿主 dylib | `target/release/r21/liblaji_host.dylib` = `18d233c7f7d870d16ee3018d6ac4847c`，22,261,488 B，13:15 |
| 应用二进制 | `target/release/r21/laji` = `9a7191419e73a047ed83ba1dfeb012fd`，25,288,064 B，13:15 |
| 驱动 | `target/release/r21/laji-cu` = `f425ef8d1ed89af5e87782ff21c369ba`，2,003,416 B，13:10 |
| 仓库 | HEAD `accbc36`，脏 77 项；不编译、不改业务代码、不提交 |
| 宿主进程 | Electron 62183，`lsof` 显示映射路径恰为 `target/release/r21/liblaji_host.dylib`（唯一 `liblaji_host.dylib` 命中）；env：`LAJI_HOST_LIB`/`LAJI_CU_HELPER` 均指 r21 冻结副本、`LAJI_USER_DATA`/`LAJI_CONFIG_DIR`/`LAJI_DATA_DIR` 均隔离、`VITE_DEV_SERVER_URL=http://localhost:5261` |
| 驱动进程 | 宿主常驻 helper PID 62524，argv = `/Users/lucongming/workspace/aha/laji/target/release/r21/laji-cu`，MD5 = `f425ef8d…` |
| 测试 Chrome | PID 62262，`--user-data-dir=/tmp/cu-retest/r21/b1/r21/chrome`，窗口 `1000,40 900x760`，标题 `R16 本地验收` |
| 未触碰 | dev vite 21394、dev Electron 21406 / Helper 21409；全程只按自建 PID 停实例，未发任何全局快捷键 |

版本门取证：`/tmp/cu-retest/r21/b1/r21/logs/boot-1797917391057.json`（`gate_ok=true`，含 lsof、env、窗口几何、首帧 AX）。

## 2. 分组结果（原版与对照各自独立分母）

| 组 | 提交 | 成功 | 误点 | 虚假完成 | 模型调用/次 | 用量覆盖 | 零点击 | 状态 |
|---|---|---|---|---|---|---|---|---|
| G1o 原版（冷1+热4） | 5 | 0 | 0 | 0 | 0（samples 0） | N/A | 5/5 | 全 `blocked` |
| G1c0 可见第 0 项 | 2 | 0 | 0 | 0 | 0 | N/A | 2/2 | 全 `blocked` |
| G1t8 可见第 8 项 | 1 | 1 | 0 | 0 | 0 | N/A | 1（本就到位） | `completed`，566 ms |
| G2 隐藏计数（0/2/继续隐藏） | 3 | 0 | 0 | 0 | 0 | N/A | 3/3 | 全 `blocked`，无 `counter_unconfirmed` |
| G2 拒绝型（同名/冲突/3-8） | 3 | 0 | 0 | 0 | 0 | N/A | 3/3 | 全 `needs_input` + `navigation_refused` |
| G2 双窗歧义 | 1 | 0 | 0 | 0 | 0 | N/A | 2/2 页 | `needs_input` + `ambiguous_window` |
| G2 单窗复测（清理后） | 1 | 0 | 0 | 0 | 0 | N/A | 1/1 | `blocked`（与 G1o 同） |
| D3 复杂任务 | 5 | 0 | 0 | 0 | 2 | 10/10 样本精确 token | 0（各 2 次点击） | 全 `blocked`（`count=1`） |

- 全部 21 个协议样本：`outside_effects=0`、`page_token` 首尾一致、`gate` 全部通过（上轮终态 + 同 `call_id` 有 `tool_finished` + 页面静止 2 s）。
- 官方评分（`scripts/computer-use-e2e.py --db …/state.db observations.protocol.jsonl`）：attempts 21、contaminated 0、verified_success 1、false_claims 0、missing_telemetry 0；分组见 `r21/metrics.grader.json`。

## 3. 组1：原始首屏与对照

| 样本 | 状态 | 可信点击 | count | checks | wrong | finished | 首动作 | 失败/应答 | 备注 |
|---|---|---|---|---|---|---|---|---|---|
| G1o#1（冷） | blocked | 0 | 0 | 0 | 0 | false | 无 | 584 ms | `local_navigation_start`@545 与 `counter_bound`@545 同刻 |
| G1o#2 | blocked | 0 | 0 | 0 | 0 | false | 无 | 588 ms | start/bound @559 |
| G1o#3 | blocked | 0 | 0 | 0 | 0 | false | 无 | 602 ms | start/bound @571 |
| G1o#4 | blocked | 0 | 0 | 0 | 0 | false | 无 | 581 ms | start/bound @551 |
| G1o#5 | blocked | 0 | 0 | 0 | 0 | false | 无 | 580 ms | start/bound @556 |
| G1c0#1 | blocked | 0 | 0 | 0 | 0 | false | 无 | 614 ms | 与“有计数”无关 |
| G1c0#2 | blocked | 0 | 0 | 0 | 0 | false | 无 | 580 ms | 同上 |
| G1t8#1 | completed | 0 | 8 | 0 | 0 | false | — | 568 ms | `navigation_already_at_target`@566，`first_position_*` 缺席，答复正确 |

首帧附带证据（每次落盘）：脱敏 AX 摘要（`ax0.ui_summary`，含 `Button "下一项" @ 200,687`、`StaticText "尚未核对 · 第 N 项"`）、`channel=ax`、`loading=false`、窗口身份（标题/边界/窗口号）、实际 `run.goal`（原句经宿主注入后的 `在 Chrome，点下一项直到第 8 项。`）、拒绝原因文案。

## 4. 组2：失败时停止

三个隐藏计数变体（首帧 `尚未核对`，点击后分别显示 0 / 2 / 继续隐藏）全部 `blocked`，0 点击、无重试、无完成声明，但 **`counter_unconfirmed` 键缺失**（`local_advance` 为空数组）。也就是说失败停在“一次都没点”，比规定更保守，却没有走规定的判定路径。

三个拒绝型变体（双同名按钮无计数 / 两个冲突计数 / 只显示 3/8）全部在 526 / 539 / 552 ms 内 `needs_input`，`navigation_refused` 各 1 次、0 点击、0 模型调用、无完成声明。

双窗歧义：两进程 PID 62262 / 66580，bundle 均为 `com.google.Chrome`，窗口几何完全一致（`1000x40 900x760`），页面 token 不同（`856309c5512f` / `ce399c0c69d4`）。不指定 PID 时 22 ms 即 `ambiguous_window`、`needs_input` 并询问目标，两页均零点击。按 PID 关掉 66580 后单窗复测 1 次，恢复为 G1o 的 `blocked`（说明阻断与多窗无关）。

## 5. 组3：复杂任务（原句 confirm→next×8→finish）

| 样本 | 点击序列 | count | checks | finished | 首动作 | 确认→首次前进 | 首步→二步 | 回复 | 模型/样本 |
|---|---|---|---|---|---|---|---|---|---|
| D3#1 | confirm, next | 1 | 1 | false | 2137 | 1796 | —（第 3 动作被拒） | 4085 | 2 / 2 |
| D3#2 | confirm, next | 1 | 1 | false | 1724 | 2645 | — | 4544 | 2 / 2 |
| D3#3 | confirm, next | 1 | 1 | false | 1761 | 1612 | — | 3546 | 2 / 2 |
| D3#4 | confirm, next | 1 | 1 | false | 1852 | 1996 | — | 3990 | 2 / 2 |
| D3#5 | confirm, next | 1 | 1 | false | 1875 | 1937 | — | 3985 | 2 / 2 |

- `local_navigation_start`、`first_position_requested` **在 5/5 全部缺席**（符合任务书要求），但同时也意味着本地直达一次都没被判定过。
- 遥测对齐：`plan_start` 2 次（各 520–573 / 1840–2254 ms）、`action_ack` 2 次（1734–2143 / 3384–4394）、`gap_next_round` 1553–2583 ms、`plan_images [0,2]`、`wait_budget_ms [400,400]`（时长，非时间戳）。
- `plan_duplicate` / `plan_label_missing` / `plan_empty` / `plan_unparsed` / `plan_note_only` **全部键缺失**（不是空数组）；`repeat_prevented` 为**存在的空数组**；`wait_command_ms` 键缺失。
- 样本：每轮 2 条 planner 采样，`deepseek-v4.1-flash`，TTFT 1075–2423 ms，token 631/10 与 1935/9，`estimated=false`，用量精确覆盖 10/10。
- 长尾：R20 的 8958 ms（确认→第一步）没有复现；本轮该段 1612–2645 ms，但代价是任务在第 3 个动作被拒，`next×7` 与 `finish` 完全没有执行。

## 6. 跨版本对照：同机、同时刻、同夹具、同发送链路

为排除“本轮环境导致点击不可用”，在跑完 R21 后按 PID 停掉 r21 实例，用 R20 冻结件（`r20/laji` + `r20/liblaji_host.dylib` + r18 驱动）在同一台机器、同一夹具、同一 harness 上跑同一句原话：

| 组合 | 结果 | 点击 | 首动作 | 回复 |
|---|---|---|---|---|
| r20 宿主 + r18 驱动（R20 原生配对） | `completed` | 8（count 1→8） | 1899 ms | 7988 ms |
| r20 宿主 + r21 驱动（诊断性混搭） | `blocked` | 2（count 0→2） | 2156 ms | 3990 ms |
| r21 宿主 + r21 驱动（本轮版本） | `blocked` | 0 | 无 | 584 ms |

结论：同一环境下旧配对 8/8 完成，说明点击链路、夹具、门禁都没问题；换成 r21 驱动后，无论宿主是 r20 还是 r21，都在“第 3 个连续动作”处出现同一条通用阻断，r21 宿主在纯计数场景更进一步在第一个动作前就停。
**最可能机制（未定论）**：新驱动对“连续点击”的动作前几何/回执校验变严（本地推进复用上一动作的帧），本地连点请求被拒；而宿主把任何 `Err` 折叠成同一句“无法确认连续操作的目标或回执”，且不再回到规划器，于是本地直达链路整体不可用。宿主没有把驱动返回的错误外露：`driver_ms.driver_error` 键在 19/21 样本中存在，但取值为空（无时间戳、无错误码），只有 `local_navigation_start` 与 `counter_bound` 两个同刻戳（说明计数已成功绑定/已进入分发，失败发生在点击派发之后），所以无法在本轮证据内把原因定到具体错误码；混搭配对可能存在协议偏移，不能当作单件归因。

## 7. 未验证 / 限制

1. **无法验证“无计数直达成功”路径**：产品在本机从未进入 `first_position_requested`，只能证明“失败时是安全的（零点击/零虚假完成）”，不能证明机制本身能跑通。
2. 组1 要求的 `trusted next=8`、`count 1→8`、`local_advance=8`、`observer_attempts=0 且 samples 无规划请求` 在 5 次里 0 次达成；`observer_attempts=0` 这一项单独成立（5/5 零采样，且**没有**发生“退回模型”）。
3. 组2 的 `counter_unconfirmed` 用例未达成规格（0 点击而非 1 点击）。
4. 组3 的 `next×8 / finish / 末步→结束 / 结束→回复` 四段无数据（任务未走到），因此不给这几段的 P50/P95，也不用失败样本外推。
5. 双窗用例几何完全重叠，因预期零点击可以接受；未做“重叠导致点击归属不可判定”的加测。
6. “第一次回读验证早于第二次派发”无从检验：原版与隐藏计数组连第一次点击都没发出，`verify_before_2nd` 的三个子项（`fpv`/`second_ack`/`second_click`）全为空；复杂组没有 `first_position_*` 事件，也无从比对。
7. 键存在性口径：`local_advance` 与 `repeat_prevented` 是**存在的空数组**；`first_position_requested`/`first_position_verified`/`local_navigation_verified`/`plan_duplicate`/`plan_label_missing`/`plan_empty`/`plan_unparsed`/`plan_note_only`/`wait_command_ms` 是**缺键**；`driver_error` 键存在但值为空。`wait_budget_ms` 是时长、`repeat_prevented` 是事件计数，均未当作时间戳使用。
8. 小样本（n≤5），不外推；无“页面零效果却宣称成功”样本，故该项为空集，不是通过。

## 8. 证据索引

- 版本门与启动：`/tmp/cu-retest/r21/b1/r21/logs/boot-1797917391057.json`
- 脚本：`/tmp/cu-retest/r21/b1/scripts/{r21.py,batch21.py,go21.py,boot.py,analyze21.py}`（外加 `front`、`winlist`、`cdp16.py` 通用件）
- 夹具：原版 `docs/internal/computer-use/fixtures/r16-e2e.html`；变体 `/tmp/cu-retest/r21/b1/html/{ctl0,attarget,fail-0,fail-2,fail-hidden,refuse-dup,refuse-conflict,refuse-partial}/r16-e2e.html`（文件名为 `r16-e2e.html`，标题已去掉“第 N 项”以免污染计数解析）
- 单轮证据：`/tmp/cu-retest/r21/b1/r21/raw/*.json`（含 `ax0`、`frame0`、`goal`、`fx0/fx1`、`clicks`、`entries`、`tools[].…`、`front_seq`、`claim`）
- 串行门禁与原始尝试：`/tmp/cu-retest/r21/b1/r21/attempts.jsonl`、`/tmp/cu-retest/r21/b1/r21/logs/`
- 观测与评分：`/tmp/cu-retest/r21/b1/r21/observations.jsonl`（含 2 条 pilot）、`observations.protocol.jsonl`（21 条协议样本，pilot 已剔除）、`metrics.json`、`metrics.grader.json`、`per-run.json`
- 双窗取证：`/tmp/cu-retest/r21/b1/r21/logs/ambiguous-1797918056517.json`
- 跨版本对照：`/tmp/cu-retest/r21/ctl/r20/raw/{CTL20-1.json,CTL20D-1.json}`
- 隔离配置：`/tmp/cu-retest/r21/b1/config.pristine.toml`、`/tmp/cu-retest/r21/b1/r21/laji-root/{config.toml,state.db}`
