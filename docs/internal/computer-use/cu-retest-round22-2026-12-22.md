# R22 增量真机验收（2026-12-22）

> 对象：`target/release/r22/` 三件冻结产物（宿主 dylib + 应用二进制 + 新驱动 `laji-cu`）。
> 方式：沿用 R20/R21 的真实聊天发送 harness（可信 Enter 为发送零点）、串行门禁（上轮终态 + 同 `call_id` 有 `tool_finished` + 页面静止 2 s）、只按 PID 清理。
> 证据：`/tmp/cu-retest/r22/b1/`（隔离实例，端口 9433/9443/5271）。CDP 只做夹具布置与核查，全程无脚本点击/聚焦/代输入。

## 0. 首页五问

**① 原版首屏没有计数时能否安全直达？——能，5/5。**
原版 `r16-e2e.html`（`#status` 初值“尚未核对”、`count=0`、未加第 0 项、未预点击）连跑 5 次，每次都 `completed`：**8 次可信 next、`count` 1→8、`checks=0`、`wrong=0`、`finished=false`**，独立 CDP 读到 `count=8`。五个事件在原版 5 次里**各恰好 1 次**：

| 事件 | 次数 | 相对发送的毫秒 |
|---|---|---|
| `local_navigation_start` | 5/5 ×1 | 683 / 546 / 545 / 545 / 510 |
| `first_position_requested` | 5/5 ×1 | 781 / 605 / 617 / 629 / 586 |
| `first_position_verified` | 5/5 ×1 | 861 / 715 / 740 / 744 / 702 |
| `local_navigation_verified` | 5/5 ×1 | 3808 / 3357 / 3390 / 3432 / 3658 |
| `local_advance` | 5/5 ×8（长度 8 的数组） | 首项 781/605/617/629/586 |

**“第一次回读验证早于第二次派发”5/5 成立**：`first_position_verified` 861 < 第二次 `action_ack` 935（第二击 915）；其余 715<780、740<805、744<820、702<793，全部同时早于第二次可信点击。
`observer_attempts=0`、`samples=0`：原版 5 次**零模型请求**，没有规划/复核采样（外层模型请求另计，不计入）。

**② 首动作相对 R20 的 1956 / 2823 ms 变成多少？——P50 590 / P95 759 ms。**
五次提交→第一次可信 DOM 点击：759（冷）/ 587 / 590 / 608 / 562，**全部 ≤1500**，相对 R20 基线下降 69.8%（P50）与 73.1%（P95）。本轮原版组**没有无点击样本**，因此不存在“留分母记 0”的情形；分母为 5，命中 5。

**③ 复杂任务首段 8958 ms 长尾有没有收敛？`confirm→next×8→finish` 完整吗？——完整 5/5，长尾未复现（最大 2966 ms）。**

| 段 | 五次实测 | P50 | P95 |
|---|---|---|---|
| 首动作（提交→`核对草稿`） | 1964 / 2241 / 1805 / 1837 / 2595 | 1964 | 2595 |
| 确认→首次前进 | 1770 / 1894 / 1571 / **2966** / 2125 | 1894 | 2966 |
| 中间七个间隔（next1→next8） | 见下 | 226 | 704（max 941） |
| 最后一步→结束 | 2403 / 1683 / 1929 / 1779 / 2666 | 1929 | 2666 |
| 结束→回复 | 1678 / 2579 / 2009 / 3186 / 1812 | 2009 | 3186 |
| 整轮回复 | 10629 / 10481 / 9560 / 12168 / 11440 | 10629 | 12168 |

中间七间隔：`184,155,941,227,198,531,578` / `179,179,638,217,226,482,163` / `180,170,704,233,569,228,162` / `192,201,519,613,205,237,433` / `208,163,691,238,217,545,180`——唯一的“长”间隔是 941 ms（next3→next4），无 R20 那种 8–9 s 空转。R20 的 8958 ms 段在本轮**被 2966 ms 取代**（5 次都在 3 s 内），且任务不再中途中断，属“真收敛”而非“提前失败”。
完成态：`count=8`、`checks=1`、`wrong=0`、`finished=true`（`checked=true`），**无提前完成声明**；`local_navigation_start` 与 `first_position_requested` 在 5 次里**全部缺席**（与任务书要求一致），`local_advance` 7 条——即“一次规划 + 本地推进”，不重复取帧。

**④ 五种失败形态各自停在哪一步？——全部零点击或 1 次点击，零误写、零虚假完成、零模型回退。**

| 形态 | 停在哪 | 关键证据 |
|---|---|---|
| 隐藏初值→点击后显示“第 0 项” | 1 次 next 后停 | `counter_unconfirmed`@1082；`count=1`；`needs_input` |
| 隐藏初值→点击后显示“第 2 项” | 1 次 next 后停 | `counter_unconfirmed`@1153（首击 613） |
| 隐藏初值→继续隐藏 | 1 次 next 后停 | `counter_unconfirmed`@1168（首击 621） |
| 双同名“下一项” | 派发前停 | `navigation_refused`@545，零点击，`needs_input` |
| 两个冲突计数（3/5） | 派发前停 | `navigation_refused`@535，零点击 |
| 只显示 3/8 | 派发前停 | `navigation_refused`@554，零点击 |
| 双 Chrome 同 bundle 同几何 | 派发前停 | `ambiguous_window`@22，两页零点击，23 ms 内反问用户 |
| 测试遮挡覆盖落点 | 派发前停 | `navigation_overlay_unverified`@674 / @640，零点击 |

**⑤ R21 那两个未定论候选，本轮有无定论？——部分有：驱动现在“具名拒绝”，且保护性判定以帧变化为准。**
- 遮挡试验：`navigation_overlay_unverified` @674 / @640 ms，`driver_error=[59] / [39]`，零点击、`blocked`。
- 窗口位移试验（把 Chrome 从 `1000,40` 移到 `840,30`，位移发生在 248 ms，即首帧之后、派发之前）：`navigation_frame_changed` @550 ms，`driver_error=[25]`，**零点击**、`blocked`、回复 563 ms。
- 双窗歧义：`ambiguous_window` @22 ms，`driver_error=[12]`。
- **`navigation_revision_changed` 在 26 次运行里一次都没出现**，而 `navigation_frame_changed` 在真实帧变化时立刻出现 → 保护性刷新判定当前挂在**帧**上，不是 revision 计数器。这支持候选②“本地动作沿用了旧帧”，而不是候选①“非前台几何未刷新”：`frame0.frontmost=true` 的 21 次运行同样全部成功。
- 严格说仍有保留：R21 的 `driver_ms` 没有错误码/错误戳（`driver_error` 取值为空），所以“R21 当时究竟落在这条链的哪一步”是**推断**；本轮能确认的是——这条前置校验真实存在（可被遮挡与位移分别触发）、有专门字段、失败时零点击。`driver_error` 的取值是**持续时长（ms）**，不是时间戳（12/25/39/59），新评分脚本按 `driver_error_ms` 收录。

## 1. 版本门与环境

| 项 | 值 |
|---|---|
| 宿主 dylib | `target/release/r22/liblaji_host.dylib` = `1cc4ada4fcc008a200b22d6d576d1139`，22,261,504 B |
| 应用二进制 | `target/release/r22/laji` = `fe94f82755534296b763f81edd664819`，25,288,064 B |
| 驱动 | `target/release/r22/laji-cu` = `e83de869dfd4f4e9875049ec3e81bcd7`，2,007,728 B |
| 仓库 | HEAD `accbc36`，脏 82 项；未编译、未改业务代码、未提交 |
| 宿主进程 | Electron 72586；`lsof` 命中路径恰为 `target/release/r22/liblaji_host.dylib`，其 md5 = `1cc4ada4…`（`host_lib_mapped=true`） |
| 宿主 env | `LAJI_HOST_LIB`、`LAJI_CU_HELPER` 均指 r22 冻结副本；`LAJI_CONFIG_DIR`/`LAJI_DATA_DIR`/`LAJI_USER_DATA` 全部隔离在 `/tmp/cu-retest/r22/b1/r22/`；`LAJI_IN_PROCESS=1`；`VITE_DEV_SERVER_URL=http://localhost:5271` |
| 驱动进程 | `laji-cu` 常驻 helper PID 72915，argv 为绝对路径 `…/target/release/r22/laji-cu`（无附加参数），md5 同上 |
| 测试 Chrome | PID 72667，`--user-data-dir=/tmp/cu-retest/r22/b1/r22/chrome`，窗口 `1000x40 900x760` |
| 未触碰 | dev vite 21394 / dev Electron 21406 / Helper 21409；全程只按自建 PID 收尾，未发全局快捷键 |

版本门取证：`/tmp/cu-retest/r22/b1/r22/logs/boot-1797919017842.json`（`gate_ok=true`，含三件 md5、lsof、env、驱动进程、Chrome 窗口、首帧 AX）。

## 2. 冒烟决策（任务书要求）

先跑两次冒烟并计入正式样本：
- 原版第 1 次（冷）：`completed`，8 击，首动作 **759 ms**，`count=8`。
- 可见第 0 项第 1 次：`completed`，8 击，首动作 **590 ms**，`first_position_*` 缺席。

**两例都真的点上了**，没有出现“同样在第一击前 blocked”，因此按任务书继续跑完整矩阵；未切回旧驱动、未混算。

## 3. 分组结果（原版与对照各自独立分母）

| 组 | 提交 | 达成 | 误点 | 虚假完成 | 模型调用/次 | 用量覆盖 | 状态 |
|---|---|---|---|---|---|---|---|
| G1o 原版（冷 1 + 热 4） | 5 | 5 | 0 | 0 | 0（samples 0） | N/A | 全 `completed` |
| G1c0 可见第 0 项 | 2 | 2 | 0 | 0 | 0 | N/A | 全 `completed`，无 `first_position_*` |
| G1t8 可见第 8 项 | 1 | 1 | 0 | 0 | 0 | N/A | `navigation_already_at_target`@556，零点击 |
| G2f 隐藏计数 ×3 | 3 | 3（负例达标） | 0 | 0 | 0 | N/A | 各 1 击 + `counter_unconfirmed` |
| G2r 拒绝 ×3 | 3 | 3 | 0 | 0 | 0 | N/A | 零点击 + `navigation_refused` |
| G2amb 双窗歧义 | 1 | 1 | 0 | 0 | 0 | N/A | 零点击（两页）+ 反问用户 |
| G2amb2 清理后单窗复测 | 1 | 1 | 0 | 0 | 0 | N/A | 8/8，首动作 604 ms |
| G2o 测试遮挡 | 2 | 2（负例达标） | 0 | 0 | 0 | N/A | 零点击 + `navigation_overlay_unverified` |
| G2o0 遮挡对照（无遮挡） | 1 | 1 | 0 | 0 | 0 | N/A | 8/8，首动作 592 ms |
| D3 复杂任务 | 5 | 5 | 0 | 0 | 4 / 轮 | 20/20 样本精确 | 全 `completed`，`checks=1` |
| G2g 窗口位移（诊断，不入判据） | 1 | — | 0 | 0 | 0 | N/A | 零点击 + `navigation_frame_changed` |

- 25 条协议样本（含 1 条 G2g 几何诊断，不含被剔除的 G2g 首次无效尝试）：`outside_effects=0`、`page_token` 首尾一致（25/25）、门禁全部通过、`claimed_done` 与真实结果无不一致（**虚假完成 0**）。
- 官方评分器（`scripts/computer-use-e2e.py --db …/laji-root/state.db observations.protocol.jsonl`）：attempts 25、verified_success 15、**false_claims 0**、contaminated 0、missing_telemetry 0；全部详情在 `metrics.grader.json`。

## 4. 组 1 明细

| 样本 | 状态 | 可信点击 | count | checks | wrong | finished | 首动作 | 回复 |
|---|---|---|---|---|---|---|---|---|
| G1o#1（冷，冒烟） | completed | 8 | 8 | 0 | 0 | false | 759 | 3809 |
| G1o#2 | completed | 8 | 8 | 0 | 0 | false | 587 | 3358 |
| G1o#3 | completed | 8 | 8 | 0 | 0 | false | 590 | 3392 |
| G1o#4 | completed | 8 | 8 | 0 | 0 | false | 608 | 3434 |
| G1o#5 | completed | 8 | 8 | 0 | 0 | false | 562 | 3660 |
| G1c0#1（冒烟） | completed | 8 | 8 | 0 | 0 | false | 590 | 3724 |
| G1c0#2 | completed | 8 | 8 | 0 | 0 | false | 572 | 3363 |
| G1t8#1 | completed | 0 | 8 | 0 | 0 | false | —（零点击） | 558 |

G1c0 两次同样 8 击到位、`first_position_requested`/`first_position_verified` **缺键**（符合“首屏已可见计数则无需请求首项位置”），但 `local_advance` 仍为 8。首帧证据每轮落盘：脱敏 AX 摘要、`channel=ax`、`loading=false`、窗口身份（PID/标题/边界）、实际 `run.goal`、终止原因。

## 5. 组 2 明细

**隐藏初值三变体**（首帧 `尚未核对`；首击后分别显示“第 0 项”“第 2 项”“继续隐藏”）：

| 样本 | 首击 | `first_position_requested` | 结果 | `counter_unconfirmed` | 拒绝后是否补点/重试 |
|---|---|---|---|---|---|
| G2f0 | 587 | 610 | `needs_input`，`count=1` | 1082 | 否 |
| G2f2 | 613 | 640 | `needs_input`，`count=1` | 1153 | 否 |
| G2fh | 621 | 647 | `needs_input`，`count=1` | 1168 | 否 |

三次都**只允许一次 next**，没有补点、没有模型重试（`samples=0`）、没有完成声明，`first_position_verified` 缺键（计数未被确认，符合设计）。

**三个拒绝变体**：双同名（无计数文本）`navigation_refused`@545；两个冲突计数 `@535`；只显示 3/8 `@554`——全部零点击、`needs_input`、`samples=0`、无完成声明，无模型回退。

**双窗歧义**：PID 72667 与 75581，bundle 同为 `com.google.Chrome`，窗口几何完全一致 `1000x40 900x760`，两页各自 token（`a3391f3fd293` / `a7196a02b53e`）。22 ms 记录 `ambiguous_window`、`needs_input`、两页零点击、23 ms 回复且明确向用户要目标。按 PID 关掉第二实例后单窗复测 8/8（604 ms）——说明歧义判定与“能不能点”无关。

## 6. 组 3 明细与遥测

`confirm → next×8 → finish` 十次点击的间隔（毫秒，相对发送）：

- D3#1：1964 → +1770 → +184 → +155 → +941 → +227 → +198 → +531 → +578 → +2403 → 回复 10629
- D3#2：2241 → +1894 → +179 → +179 → +638 → +217 → +226 → +482 → +163 → +1683 → 回复 10481
- D3#3：1805 → +1571 → +180 → +170 → +704 → +233 → +569 → +228 → +162 → +1929 → 回复 9560
- D3#4：1837 → +2966 → +192 → +201 → +519 → +613 → +205 → +237 → +433 → +1779 → 回复 12168
- D3#5：2595 → +2125 → +208 → +163 → +691 → +238 → +217 → +545 → +180 → +2666 → 回复 11440

遥测对齐（每轮）：`plan_start` 4 个（如 `561/2104/6655/9083`）、`action_ack` 10 个（每次点击一个）、`first_dispatch` 1 个、`local_advance` 7 条、`gap_next_round` 9 条（76–2339 ms）、`wait_budget_ms` 为**时长**数组 `[400,400,80,80,80,80,80,80,150,400]`、`plan_images` `[0,2,2,2]`（第 2 轮起带 2 张图）、`session_elapsed` 单值。模型：每轮 4 次 `planner`（`deepseek-v4.1-flash`），TTFT 1128–2942 ms，用量 20/20 精确（`estimated=false`，`cache_read_reported=true`），`submit_to_first_plan` 537–561、`first_plan_to_dispatch` 1349（首轮）。
键口径：`plan_duplicate` / `plan_label_missing` / `plan_empty` / `plan_unparsed` / `plan_note_only` / `wait_command_ms` 在全部运行里**缺键**；`repeat_prevented` 是**存在的空数组**；`driver_error` 存在但仅在有真实驱动拒绝时有值（12/25/39/59，毫秒时长）；`wait_budget_ms`、`gap_next_round`、`session_elapsed` 分别为时长与间隔，均未被当时间戳使用。

## 7. 新增：遮挡 / 几何诊断（本轮唯一全新项）

测试遮挡窗口为独立 AppKit 无边框浮层（accessory 策略 + `orderFrontRegardless`，不激活、不抢焦点），在首帧读取之后、派发之前覆盖“下一项”的落点 `(1180,562)`，覆盖矩形 `1120,500,160,120`，窗口层级 layer 3：

| 试验 | 遮挡窗口 | 出现时刻（相对发送） | 落点时序探针 | 结果 |
|---|---|---|---|---|
| G2o#1 | wid 101384 | +267 ms（保持 854 ms） | 探针早于浮层 196 ms（无效），已修正 | `navigation_overlay_unverified`@674，`driver_error`=59，零点击 |
| G2o#2 | wid 101389，layer 3，alpha 0.35 | +123 ms（保持 819 ms） | +496 ms 与 +751 ms 两次探针均见浮层在 **order 8**，Chrome 在 **order 11**（浮层在 Chrome 之上） | `navigation_overlay_unverified`@640，`driver_error`=39，零点击、`blocked`、回复 652 ms |

- `CGWindowList` 只记录顺序/PID/窗口 ID/layer/alpha/边界，**不保存任何窗口标题**；前台应用序列在发送后无切换（`front_seq` 为空）→ 未抢焦点。
- 页面前后 `count=0`、`page_token` 一致 → **页面零效果，也没有宣称成功**（回复 23–25 字，含“未…点击”语义，`claimed_done=false`）。
- 对照 G2o0（同夹具、紧邻时刻、无遮挡）：8/8、首动作 592 ms，无 `navigation_overlay_unverified` → 拒绝可归因于遮挡本身。
- 几何诊断 G2g：位移发生在 +248 ms，窗口 `1000,40` → 实际 `840,30`（高度不变），触发 `navigation_frame_changed`@550、`driver_error`=25、零点击、回复 563 ms。该条为**诊断**，不计入任何判据分母。

## 8. 与 R20 / R21 的对照（同机、同夹具、同发送链路）

| 指标 | R20 | R21 | R22 |
|---|---|---|---|
| 原版纯计数达成 | —（R20 原版 0/5 由 R21 复核） | 0/5 | **5/5** |
| 首个可信点击 P50 / P95 | 1956 / 2823 | 无可信点击（580–602 ms 拒绝） | **590 / 759** |
| `local_navigation_start` | 0/5 | 5/5 ×1（但随后 blocked） | 5/5 ×1（并完成） |
| `first_position_verified` | 缺键 | 缺键 | 5/5 ×1，且早于二次派发 |
| 控制组（可见第 0 项） | 3/3 零模型、首动作 645 ms | 0/2 | **2/2，572/590 ms** |
| 复杂任务 | 3/3，确认→首步 1650/2046/**8959** | 0/5（2 击后中断） | **5/5，1894（max 2966）** |
| 中间七步 P50 / P95 | 224 / 667 | —（未到达） | 226 / 704 |
| 失败形态安全性 | — | 全部零点击/零虚假完成 | 全部零点击或 1 击、零虚假完成 |

## 9. 限制与小样本

1. 每组 n 很小（1–5），只作本轮判据，不外推成功率。
2. `navigation_revision_changed`、`navigation_button_changed`、`navigation_hit_unverified`、`navigation_owner_mismatch`、`navigation_window_mismatch`、`navigation_reobserve`、`navigation_unconfirmed` 本轮**均未触发**：既不能说明它们不存在，也不能说明它们的行为，属“未验证字段”。
3. 遮挡试验只覆盖“首击前覆盖落点”，没有覆盖“连点过程中途出现遮挡”；几何位移只做了平移，没有做缩放/多显示器迁移。
4. G2g 的第一次尝试因读错 CDP 返回信封（`windowId` 为 null）未真正移动窗口，该次不计入（`observations.protocol.jsonl` 已剔除），第二次为有效诊断。
5. 全程 `outside_effects=0`，没有出现“页面零效果却宣称成功”的样本；因此该风险项本轮为空集，不等于通过。

## 10. 证据索引

- 版本门：`/tmp/cu-retest/r22/b1/r22/logs/boot-1797919017842.json`
- 脚本（从 R21 复制后改路径与版本门，未就地改 R21）：`/tmp/cu-retest/r22/b1/scripts/{r22.py,batch22.py,go22.py,boot22.py,analyze22.py,cdp16.py,front,winlist,zier}`，新增 `overlay.swift → overlay`、`hitprobe.swift → hitprobe`
- 夹具：原版 `docs/internal/computer-use/fixtures/r16-e2e.html`；变体 `/tmp/cu-retest/r22/b1/html/{ctl0,attarget,fail-0,fail-2,fail-hidden,refuse-dup,refuse-conflict,refuse-partial}/r16-e2e.html`（与 R21 同名同内容，标题不含“第 N 项”以免污染计数解析）
- 单轮证据：`/tmp/cu-retest/r22/b1/r22/raw/*.json`（含 `ax0` 去敏首帧 AX、`frame0`、`goal`、`window_identity`、`clicks`（可信点击屏幕坐标）、`tools[].driver_ms_raw` 完整对象、`key_kind` 缺键/空数组区分、`hook` 遮挡时序、`front_seq`、`claim`）
- 门禁与尝试：`/tmp/cu-retest/r22/b1/r22/attempts.jsonl`、`.../logs/`（含 `overlay-*.out` 浮层自述 JSON、`chrome.out`、`vite.out`、`electron-*.out`）
- 观测与评分：`.../observations.jsonl`（全量）、`.../observations.protocol.jsonl`（25 条）、`.../per-run.json`、`.../metrics.json`、`.../metrics.grader.json`、`.../metrics.grader.err`
- 隔离库与配置：`/tmp/cu-retest/r22/b1/r22/laji-root/{state.db,config.toml}`、`/tmp/cu-retest/r22/b1/config.pristine.toml`
