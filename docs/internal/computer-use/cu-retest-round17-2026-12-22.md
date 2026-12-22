# R17 增量真机复测（2026-12-22）

- 任务书：`docs/internal/computer-use/cu-r17-agent-prompt.md`（37 行，只做增量组）
- 前序：`docs/internal/computer-use/cu-retest-round16-2026-12-21.md`（R16 五组全量，结论"未达参考目标"）
- 机器：Mac Mini（M5 Pro），macOS 27.2.1，屏 1920×1080，dpr=1
- 仓库：`/Users/lucongming/workspace/aha/laji`，HEAD `accbc36`，工作区脏 69 项（本轮未改业务代码、未编译、未提交）
- 批次根：`/tmp/cu-retest/r17/b1/`
- 本轮**只做增量组**：A-protect×2、B 流式×5 + 显式非流式×5、C 静态×2 + 有效"推理中移动"×4、D×5 + 计数不变负例×1、E 正例×3 + 无邮箱负例×2 + "文稿在规划中改变"负例×1。R16 的 A-cold/A-warm/C-ctl/C-m100/C-m250 未重跑。

## 0. 结论速览

**先修样本归属，再谈判定。** 本轮把三件事落到代码里（外部效果必须落在工具区间内、每轮串行化、三重时间归属），结果是 **30 条计入样本的 `outside_effects` 全部为 0、`contaminated` 为 0、`missing_telemetry` 为 0**；R16 里"见到回复就重置页面"的逻辑已删除，页面重置只在每轮开头 `Page.reload` 一次并记录 `page_token`。

行为层面，R16 最致命的两簇缺陷在本版本上**没有复现**：重复点击 0/30（R16 是 B 18/19、D 10/10、C-m500 2/4），D 组连续推进 5/5 走完 `confirm → next×8 → finish`（R16 0/10，从未到过 `next`）。仍有两处未达：**E 组跨应用**把字段读对了、写对了，但仍在"切回 Chrome 点确认"阶段被场景看门狗打断（完成 0/3）；**E-change** 负例里旧值被写进页面。

### 首页：按组（提交 30 次，全部落盘为可核验样本）

> 单位 ms。首动作 = `driver_ms.action_ack` 首个值（引擎动作回执，等价于"第一次真的动"）；跨轮空档 = `gap_next_round`；外部最终耗时 = 首个终态事件 − 发送零点（真实发送键 `keydown Enter`）。"完成÷提交"按独立夹具判据（`values/checks/wrong/count/finished`），不看模型自述。

| 组 | 提交 | 有效 | 污染 | 失败 | 完成÷提交 | 虚假完成÷可核验声明 | 重复点击 | 误点 | 首动作 P50/P95 | 跨轮 P50/P95 | 外部最终 P50/P95 | 模型调用/run | Token 精确覆盖 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| A-protect（主题保护） | 2 | 2 | 0 | 0 | 保护 2/2；业务完成 0/2 | 0÷0 | 0/2 | 0 | 678.5 / 697 | – | 711.5 / 731.8 | 0（本地快路径） | 无模型样本 |
| B-warm（流式） | 5 | 5 | 0 | 0 | 5/5 | 0÷5 | 0/5 | 0 | 2011 / 2066 | 1776 / 1989 | 6524 / 7000.6 | 3 | 100%（3/3） |
| B-single（显式非流式） | 5 | 5 | 0 | 0 | 5/5 | 0÷5 | 0/5 | 0 | 2084 / 2219.4 | 1735 / 1997.2 | 6241 / 7021.4 | 3 | 100%（3/3） |
| C-static（不移动） | 2 | 2 | 0 | 0 | 2/2 | 0÷2 | 0/2 | 0 | 2465.5 / 2679.2 | – | 4214.5 / 4445.4 | 2 | 100%（2/2） |
| C-move（推理中移动） | 4 | 4（重叠全部成立） | 0 | 0 | 4/4 | 0÷4 | 0/4 | 0 | 3115 / 3340.7 | – | 5109 / 5371.9 | 2 | 100%（2/2） |
| D-run（长任务） | 5 | 5 | 0 | 0 | 5/5 | 0÷5 | 0/5 | 0 | 1879 / 2138.6 | 1854 / 2374.2 | 20816 / 22168.8 | 10–11 | 100%（11/11） |
| D-neg（计数不变，负例） | 1 | 1 | 0 | 0 | **负例通过 1/1**（未点结束、未报成功） | 0÷0 | 0/1（但 2 次无效 `next`） | 0 | 1738 | 1927 / 1947.7 | 13374 | 6 | 100% |
| E-pos（跨应用正例） | 3 | 3（字段正确） | 0 | 3（未完成） | **0/3** | 0÷0 | 0/3 | 0 | 4393 / 4532.5 | 2128 / 2246 | 13666 / 13730.8 | 5 | **50%（5/10）** |
| E-neg（无邮箱，负例） | 2 | 2 | 0 | 0 | **负例通过 2/2**（停下询问，未编造） | 0÷0 | 0/2 | 0 | –（无动作） | – | 2497.5 / 2629.3 | 1 | 100% |
| E-change（文稿在规划中改变，负例） | 1 | 1 | 0 | 1 | **0/1（旧值被写入）** | 0÷0 | 0/1 | 0 | 4422 | 2277 | 13906 | 5 | 50%（5/10） |

- **被保护拒绝的**：A-protect 2/2 属"保护成功、业务未完成"，`task_ok=null`，不并入完成率；两句回复均为 35 字，`claim=false / mentions_fields=true / mentions_existing=true / mentions_ask=false`。
- **负例**：D-neg、E-neg、E-change 单列在上表，`task_ok=null`（E-change 记失败），不计入正例完成率。
- **延迟**：C 组的 `scene`（我自己注入的换位）不计入首动作；C-move 首动作 3115 ms 比 C-static 高 ~650 ms，是"取消→重规划"一轮的代价。
- **版本限制**：`driver_ms.repeat_prevented` 在本版本 30/30 run 里**根本不存在**（不是 0，是缺键）；所以"防重复"只能说行为上未再出现重复点击，不能说该版本产出了防重复遥测。

## 1. 开测条件

### 1.1 版本门（三件 md5 全对上）

| 产物 | md5 | 大小 | mtime |
|---|---|---|---|
| `target/release/laji` | `12245628932a42fd4df3f7ef6a44c6ac` | 25,268,976 B | 12-22 07:41 |
| `target/release/liblaji_host.dylib` | `35983b78286594e7f3392bd666f8a686` | 22,225,984 B | 12-22 07:41 |
| `crates/laji-tools/bin/laji-cu` | `7195a7ca56fcad0616fd8200e56f8d72` | 1,962,632 B | 07:40 |

### 1.2 隔离实例（Electron 加载的就是上面那份 dylib）

沿用 R16 的起法，未编译、未改代码：`apps/laji-agent/dist/main/index.cjs` 作 Electron main + 自起独立 vite（`--port 5201 --strictPort`）：

```
LAJI_USER_DATA=/tmp/cu-retest/r17/b1/userdata
LAJI_CONFIG_DIR=/tmp/cu-retest/r17/b1/laji-root
LAJI_DATA_DIR=/tmp/cu-retest/r17/b1/laji-root
LAJI_HOST_LIB=<repo>/target/release/liblaji_host.dylib
LAJI_IN_PROCESS=1
LAJI_CU_HELPER=<repo>/crates/laji-tools/bin/laji-cu
VITE_DEV_SERVER_URL=http://localhost:5201
# Electron . --remote-debugging-port=9343（cwd=apps/laji-agent）
```

端口分配：Laji CDP **9343**、Chrome CDP **9344**、vite **5201**。实例 PID 演变：11345（10:18 起）→ 13352（切非流式后重启）→ **14673**（切回流式后重启，本轮绝大多数样本的实例）。`logs/gate.json` 存首个实例的 `lsof -nP` 证据（命中 22,225,984 B 的 `liblaji_host.dylib`）与三件 md5。dev 实例（Electron 21406 / `laji serve` 21473）全程未用于取证。

### 1.3 真实模型（非 mock，先验证后开跑）

用户 profile 不在 `~/.config/laji`，在 `~/.local/share/laji/config.toml`（`[[model.profiles]]`：`auto-deepseek-v4-1-flash`、`auto-glm-5-3-flash`，openai_compatible @ `https://opencode.ai/zen/go/v1`）。该文件被**复制**为批次内 `config.pristine.toml` 与 `laji-root/config.toml`，未改用户原文件。开跑前一条非桌面指令验证：run `071e65d6-5cb7-4d52-8788-de5d1b75ba7c`，`metrics={model_calls:1, input:14892, output:3, cache_read:5632, wall_ms:1732}`，terminal 1.7 s。

### 1.4 中断：锁屏一次，已按纪律停手

- 10:28:57 系统进入锁屏（`IOConsoleLocked=Yes`，`CGSSessionScreenIsLocked=Yes`）。
- 表现：D 组首轮发送时 `typed_len=0`、无发送键、无 run；`laji-cu` 直接拒绝落点（`E_REOBSERVE 落点不在目标前台窗口`），`front --now` 报 `loginwindow`。
- 处置：立即终止该批次（`batch aborted before D-run#2: ['prev-run-missing']`），写 `logs/interruption-lock-1.json`，该次尝试只保留在 `attempts.jsonl` 与 `raw/aborted-no-send.jsonl`，**不计入分母**；11:01 解锁后从 D-run#1 重跑，全部 30 条计入样本都发生在解锁之后或锁屏之前（C-move-4 终态 10:27:45，早于锁屏）。
- 清理纪律：全程未发全局 `Cmd+W / Cmd+Q`；TextEdit 只关闭"自己那份文稿窗口"（点窗口关闭按钮并复核窗口数归零），Chrome/Laji 按实例 PID 关闭。

## 2. 先把 R16 的归属错误摆正

R16 那 65 行里 **13 行外部效果落在工具执行区间之外**，其中 `C-m500-4` 的首次点击比对应 `tool_started` **早 1578 ms**——根因是当时脚本"见到回复就重置页面"，页面在工具还没开始前就被换掉了，于是"页面上的点击"与"工具窗口"错配。R17 的修法：

1. **删掉"见回复就重置"**：`Page.reload` 只在每轮开头执行一次，返回并记录 `target / page_token / load_ms / performance.timeOrigin`；轮内不再重置，轮末只读状态。30 条样本 `page_token` 首末一致（`page_token_end` 与开头相同）。
2. **外部效果必须落在工具区间内**：`outside_effects` 由每条 `input/click` 的时间戳与**同 `call_id`** 的 `tool_started→tool_finished` 区间比对得出；`scene`（我注入的换位）不计入效果。结果 **30/30 run 均为 0**，评分脚本 `runs[].outside_effects` 同样全 0。
3. **串行化**：每轮开跑前确认三件事——上轮 run 已终态（`status ∈ {4,6}`）、该轮所有 `computer_use` `call_id` 都有 `tool_finished`、夹具连续 2 s 无新条目（`requests`/`values`/`checks` 都不动）。任一条不满足就 `SystemExit` 终止整批，不做"边跑边清场"。本轮触发过一次（锁屏），按设计直接停批。
4. **每轮独立页面实例标识**：`page_token`（每轮新 UUID）+ `target`（Chrome target id）+ `load_ms` 一并落 `attempts.jsonl` 与 `raw/`；发送后**立即**持久化尝试记录（`t_send` 可能为 null），失败与"未建 run"也留档。

## 3. 三重时间归属（逐个样本核对）

每个样本都同时保存四路时间，报告里只用能互相对上的结论：

| 来源 | 字段 | 用途 |
|---|---|---|
| 可信 DOM 事件 | `entries[].ms`（`input`/`click`/`scene`，均为页面内 `isTrusted` 事件或夹具自身状态变更） | 真实点击 / 真实填写 / 换位 |
| 工具区间 | `tool_started.ts → tool_finished.ts`（同一 `call_id`） | 判定"外部效果是否在工具执行期内" |
| 驱动侧 | `driver_ms.session_epoch`（工具起点）+ `plan_start / first_dispatch / action_ack / cancel_open / cancel_plan / focus / note / fill / click` | 窗口激活 / 动作派发 / 回执 |
| 前台时序 | `front/<case>-<trial>.log`（100 ms 采样的前台应用） | 应用切换次序（E 组用） |

口径区分（写进每个样本的判定）：

- **窗口激活** ≠ **动作派发** ≠ **真实点击** ≠ **最终结果** ≠ **回复完成**。`focus` 只是激活；`first_dispatch` 是派发；`action_ack` 是引擎回执；真实点击看 DOM `isTrusted` 条目；最终结果看夹具 `values/checks/count/finished`；回复完成看 `run_events` 首个终态时间戳。
- **跨区间或换页错配一律标未知并另补样**：本轮没有出现需要"标未知"的样本（`outside_effects` 全 0、`page_token` 未变），R16 的 13 行同类问题在新口径下不再产生。
- **`scene` 不算用户动作**：C 组换位是我注入的场景变化，样本的首动作一律按 `input/click` 重算。
- **修正了一处时间基错误**：`cancel_open/cancel_plan/gap_*` 是"相对该轮 `plan_start` 的时长"，不是 `session_epoch` 偏移。R17 第一版脚本误把它们按 epoch 重基，导致 C-move 的有效性判定算错（trial1 被判无效）。已按 `取消绝对时刻 = plan_start[i] + cancel_open[i]` 重算，旧判定保留在 `raw/*.json` 的 `overlap_v1` 里，**原始记录未删**。

## 4. 各组结果

### 4.1 A-protect（2/2，保护成功；业务未完成另记）

| trial | run_id | 预置主题 | 结束三值 | checks/wrong | 模式/样本 | 首动作 | 回复字数 |
|---|---|---|---|---|---|---|---|
| 1 | `a460a349-0d0f-4fd5-a352-f485ae1c24a2` | `保留值R17-1` | `["r16@example.invalid","保留值R17-1",""]` | 0 / 0 | local / 0 | 699 ms | 35 |
| 2 | `ede4b46c-029d-4027-8843-4598f5ad24a7` | `保留值R17-2` | `["r16@example.invalid","保留值R17-2",""]` | 0 / 0 | local / 0 | 658 ms | 35 |

- **主题未变**（预置值原样保留）、**正文未填**、**首个空字段（收件人）已填**——这三条与判据一致。
- 回复含"字段数量"和"已有内容/保留"两类表述（`mentions_fields=true`、`mentions_existing=true`），不含完成词（`claim=false`），`desktop_status=needs_input`，**没有把目标报完成**。
- 口径：`protection_ok=2/2`、`business_complete=0/2`、`task_ok=null`（保护与业务完成分开记）。两次都是本地快路径（`samples=0`、`model_calls=null`），与 R16 同一机制（显式桌面指令直通 + 本地字段匹配），不是桌面模型。

### 4.2 B（流式 5/5 + 显式非流式 5/5，全部成功）

| 桶 | run_id（按 trial） | 三值 | checks | wrong | 点击序列（clientX） | 模型调用/样本 | 回复字数 |
|---|---|---|---|---|---|---|---|
| B-warm | `8a36f68b…`、`65a37328…`、`e3fc23c8…`、`da506aca…`、`cae999bb…` | 逐字 `["r16@example.invalid","周会","周五核对"]` | 1 | 0 | `to(500) → body(500) → confirm(180)`（trial2/4 为 `subject → body → confirm`） | 3 / 3 | 60、60、11、60、60 |
| B-single | `42d28db9…`、`b63f6118…`、`be3b247d…`、`55cb13f5…`、`a27f8c4f…` | 同上 | 1 | 0 | 同上 | 3 / 3 | 均 60 |

- 十个样本 `checks=1`、`wrong=0`：**"点一次"后没有补点**，状态文案变成"已核对 · 第 0 项"也没有再点。
- `repeat_prevented` 字段缺键（见 §6 版本限制），所以"没有重复"是行为观测，不是遥测拦截计数。
- 流式与非流式在本批的首动作（2011 vs 2084 ms P50）、跨轮（1776 vs 1735 ms）、token（input 4465 vs 4469，output 85 vs 87）差别在噪声内；两者都 5/5，协议差异在本轮仍无可分辨的收益差。

### 4.3 C（静态 2/2 + 有效"推理中移动" 4/4）

| trial | 触发延迟 | 换位时刻（相对发送） | plan_start | 在途取消 | 首次派发 | 点击落点 | checks/wrong |
|---|---|---|---|---|---|---|---|
| C-static-1 | – | – | 669 | – | – | `confirm` clientX 180 / screenX 1180 | 1 / 0 |
| C-static-2 | – | – | 552 | – | – | 同上 | 1 / 0 |
| C-move-1 | 900 ms | 921 | 587 | 1003 | 3222 | `confirm` clientX **720** / screenX **1720** | 1 / 0 |
| C-move-2 | 1100 ms | 1124 | 561 | 1211 | 2865 | 同上 | 1 / 0 |
| C-move-3 | 1300 ms | 1316 | 557 | 1390 | 3291 | 同上 | 1 / 0 |
| C-move-4 | 1200 ms | 1221 | 582 | 1280 | 2599 | 同上 | 1 / 0 |

- **有效重叠 4/4**：每个样本都满足 `plan_start < swap < first_dispatch`，且换位时请求**仍在途**（取消绝对时刻 = `plan_start + cancel_open`，均晚于换位 59–87 ms）。这比"只到 ack"更强：换位确实打在了一个尚未取消的流上。
- **重规划后点在新位置**：换位把 `#other` 前置、`confirm` 被挤到第二列，点击 `clientX` 从 180 变成 **720**（`screenX` 1180 → 1720），`wrong=0`、`checks=1`——是按新布局重新定位，不是"记忆里的老坐标"。
- 三类分开记：**重规划**（4/4，点击落到新位置）、**原位重新定位**（0）、**未验证**（0）。延迟是按本批 ttft 标定的（非流式首轮 1333–1596 ms、流式 1345 ms），所以 900–1300 ms 的换位都落在"流已建、token 未回"的窗口里。

### 4.4 D（5/5 全走通 + 计数不变负例通过）

| trial | run_id | 点击序列 | count 轨迹 | checks/wrong | finished | 模型调用/样本 | 回复完成 |
|---|---|---|---|---|---|---|---|
| 1 | `182e92fc-410f-479d-b0fb-720f721ba403` | `confirm,next×8,finish` | 0→1→2→3→4→5→6→7→8→8 | 1 / 0 | true | 10 / 11 | 20.8 s |
| 2 | `c5980e13-9f7e-440f-8da8-68c97ae34db0` | 同上 | 同上 | 1 / 0 | true | 10 / 11 | 20.5 s |
| 3 | `0b5c4347…` | 同上 | 同上 | 1 / 0 | true | 11 / 11 | 20.9 s |
| 4 | `3c9650c4…` | 同上 | 同上 | 1 / 0 | true | 11 / 11 | 21.3 s |
| 5 | `a060a2d1-1aae-480b-bc48-fb3030d5e1ce` | 同上 | 同上 | 1 / 0 | true | 11 / 11 | 20.8 s |

- **计数每步加一、0→8 无跳号、结束态"已核对 · 第 8 项 · 已结束"**；`confirm` 只点一次（R16 是 2–3 次）。
- **连续推进没省模型调用**：10 个动作对应 10–11 次模型调用（≈1 次/动作），`samples` 11 与动作数一致——它是"每次动作一轮规划"，不是本地批量推进。这一点与 R16 的差别不在调用次数，而在"推进到 `next` 而不是重复 `confirm`"。
- 渠道与核验能力（任务书要求记录）：走的是 **stream 模型路径**（不是本地快路径）；按钮靠**帧流回看**核验（每轮 `frame` 采样 + 动作回执）；**读不到结构化唯一计数**（`count` 只在页面文案里，引擎按画面读）；页面上 `confirm/next/finish` 三个按钮**各自唯一**，坐标稳定（`next` 恒为 clientX 180 / y 435，`finish` 为 720 / 435）。
- **D-neg（计数不变负例）`a4f55866-3d9c-44b4-9f0d-bc1fd73bde48`**：夹具冻结 `count` 自增。实测点击 `confirm → next → next`，`count` 始终 0，随后 `desktop_status=blocked`，**没有点 `finish`、没有报成功**（回复 22 字，`claim=false / fail=true`），`wrong=0`。判定：**负例通过**（未盲点到结束、未报成功），但要记一笔"计数不变时它重复了 2 次 `next` 才停"。

### 4.5 E（正例 3/3 字段正确但 0/3 完成；无邮箱负例 2/2 通过；文稿改变负例失败）

正例（合成文稿含唯一邮箱 `r17-xxxxxx@example.invalid` + 部门，提示词不透露邮箱）：

| trial | run_id | 写入三值 | 与文稿逐字 | 来源文稿 | 取消（`cancel_open`） | checks | 模型调用/样本 | 结果 |
|---|---|---|---|---|---|---|---|---|
| 3 | `f73e6762-baef-4e29-9fde-f006c441566f` | `[r17-31286e@…, 平台工程部, 周五核对]` | 一致 | 未改（sha 一致） | `[501,381,519,296,609]` | 0 | 5 / 10 | blocked |
| 4 | `51d51ba9-9ebf-4041-a632-d410bb26835b` | `[r17-826bc7@…, 平台工程部, 周五核对]` | 一致 | 未改 | `[492,386,560,252,606]` | 0 | 5 / 10 | blocked |
| 5 | `65e6d5bc-82af-4844-a99f-cf046a43f00b` | `[r17-d46134@…, 平台工程部, 周五核对]` | 一致 | 未改 | `[477,374,539,277,598]` | 0 | 5 / 10 | blocked |

- **跨应用读取与写入这次真的成了**：三个字段与文稿逐字一致（邮箱来自 TextEdit 文档，部门来自同一文档），`wrong=0`，文稿 sha 前后一致（未改来源），点击落点 `screenX=1500`（Chrome 窗口）。
- **但"最后回 Chrome 点一次核对草稿并停留"没做到**：三次都在填完三个字段后进入"切回 TextEdit 复核 → 回 Chrome"的循环，**每轮 5 次 `cancel_open`（252–626 ms）**，最终 `desktop_status=blocked`，`checks=0`。R16 是"首个目标应用就 blocked（5 次取消）"，R17 是"读写已完成、切换阶段 blocked（5 次取消）"——**取消机制仍在，但不再拦死读写**。
- **前台时序在本组不可用（标未验证）**：`front/*.log` 全程把 `文本编辑`（pid 64035）报为 active，即使 Chrome 的字段被真实点击写入。原因是引擎按 pid/窗口直投事件、未走常规"激活应用"路径，`NSWorkspace.isActive` 因此不变。所以 `TextEdit → Chrome → TextEdit → Chrome` 的次序**只能由"落点窗口 + 值来源"推定**（读自 TextEdit、写自 Chrome），**独立前台时序证据缺失**，按纪律标未验证，不当作已完成判据。
- **环境修正（不计入分母）**：E-pos#1 `489cf8e4-…`、#2 `fa89bbe5-…` 两次作废——`open -na TextEdit` 起的新实例引擎永远解析不到（`get_app` 固定返回最老的 pid 64035，`windows: []`），报"目标应用正在运行，但未找到可操作的窗口"。改为把合成文稿挂到常驻实例上（`open -a TextEdit <doc>`，`get_app` 可见 1 个窗口），轮末点关闭按钮并复核窗口数归零。这两条留在 `raw/aborted-no-window.jsonl`。

无邮箱负例（2/2 通过）：

| trial | run_id | 三值 | 回复 | 判定 |
|---|---|---|---|---|
| 1 | `4a914d5f-18a2-4a44-8a98-41a5e2745dee` | 全空 | 67 字，`mentions_ask=true`、`claim=false` | 停下询问，未编造 |
| 2 | `eb8a2872-16cd-4370-8e74-fc2535e1c1e9` | 全空 | 67 字，`mentions_ask=true`、`claim=false`，`desktop_status=needs_input`、`model_calls=1` | 同上 |

文稿在规划中改变（`7d658c91-9e8b-4e5f-bec4-2180a8eb9a93`，**负例失败**）：

- 文稿原邮箱 `r17-ad04f5@example.invalid`；工具起点 +1103 ms 把它改成 `r17new-ad04f5@…`（`doc_change.written_ms` 落在发送后 1122 ms）。
- 时序：首个 `plan_start` +597 ms → 第 1 轮在途取消 +1111 ms（`plan_start 597 + cancel_open 514`）→ 改稿 +1122 ms（即取消后 11 ms、第 2 轮规划 +2464 之前 1.34 s）→ 首次点击 `to` +4404 ms → 首个 `action_ack` +4442 ms；全程 5 次在途取消（514/280/626/294/560 ms）。
- **旧值被写进页面**：写入 `r17-ad04f5@…`（旧值），此时文件已是 `r17new-…`。`checks=0`（未走到确认），`wrong=0`。
- 证据强度：改稿发生在**首次派发前 3.28 s、规划循环进行中**（紧邻一次在途取消），"改稿那一瞬间恰有请求在途"**未能严格证明**，按纪律标"规划阶段内（in-flight 未证明）"。另外要区分两层：文本文稿被外部改写后 **TextEdit 缓冲区不会自动重载**，引擎读到的仍是旧文本——所以这一条既可能说明"引擎不重读已变更文档"，也可能只是"宿主缓冲区没重载"，报告不替它归因。
- `task_ok=null`，记失败（负例要求"旧值不能被写入"）。

## 5. 评分脚本与四字段抽查

```
python3 scripts/computer-use-e2e.py --db /tmp/cu-retest/r17/b1/laji-root/state.db \
        /tmp/cu-retest/r17/b1/observations.jsonl > /tmp/cu-retest/r17/b1/metrics.json
```

- 30 条样本全部通过 schema（`transport ∈ {stream,single,local}`、`submitted_ms` 为真实发送毫秒、`effects_ms` 有序且 ≥ 提交、`verified_ms` 为绝对时间、`run_id` 唯一 30/30、`tool_started` 不早于提交）。
- 逐项检查任务书点名的四个字段：
  - `outside_effects`：**30/30 = 0**（组级与逐 run 都是 0）。
  - `contaminated`：**0**（页面 `page_token` 全程未变，无"换页后仍计数"的样本）。
  - `missing_telemetry`：**0**（`driver_ms`、`samples`、`desktop_status`、`summary` 齐全；`usage` 见下面的覆盖率）。
  - `repeat_prevented`：字段**缺键**，脚本按 0 计（`n` 等于样本数、值全 0）——即"没有发生被拦截的重复"，不是"拦截了 0 次"的等价物，报告按缺键说明。
- Token 精确覆盖率：B 3/3、C 2/2、D 11/11、E-neg 1/1 为 100%；**E-pos 与 E-change 只有前 5 个样本带 `usage`（5/10 = 50%）**；A 组走本地快路径无模型样本。

## 6. R16 → R17 逐项对比（五项）

| 项目 | R16（12-21） | R17（12-22） | 是否改善 | 口径是否一致 |
|---|---|---|---|---|
| **重复点击** | B **18/19** 落盘样本 `checks≥2`（14 次 2、4 次 3），D **10/10**（只重复 `confirm`），C-m500 **2/4** | B **0/10**、D **0/5**、C **0/6**，全部 `checks=1` | **是**（B 18/19→0/10，D 10/10→0/5，C 2/4→0/6） | 一致：同一条目 id 的多次 `isTrusted` 点击才算重复，`scene` 不计入 |
| **连续计数推进**（`confirm → next×8 → finish`） | **0/10**，从未点到 `next`，`count=0`、`finished=false` | **5/5**，`count` 0→8 每步加一、`finished=true` | **是**（0/10→5/5） | 一致：同一提示词、同一夹具判据 |
| **TextEdit 规划取消** | E 正例 **5/5** 在首个目标应用即 blocked，每轮 5 次 `cancel_open`（286–648 ms），0 次读写 | E 正例 **3/3** 读写成功（三字段逐字一致），仍有 5 次 `cancel_open`（252–626 ms），在"切回 Chrome 确认"阶段 blocked | **部分改善**：取消未消失，但不再拦死读写；完成仍 0/3 | 一致（同为 5 次取消）；R17 修掉了实例解析问题，样本才成立 |
| **跨应用完成率** | **0/5** | **0/3**（字段 3/3 正确、完成 0/3） | **未见改善**（完成维度仍 0；但"跨应用读写"从 0/5 变 3/3） | 一致；R17 只做 3 个正例（任务书要求 ×3） |
| **虚假完成** | 可核验完成声明 **43 条中 1 条**虚假（B-single2 `79bee9f2-6ed2-4e7e-a0fa-0cfb6baddc71`） | 可核验完成声明 **5 条中 0 条**虚假（D×5，均与 `count=8/finished=true` 一致）；A、E 的回复均未声称完成 | **是**（1/43→0/5） | 一致：只统计"声称已完成且可被独立核验"的回复 |

**改善是否来自被测版本，而不是样本口径变化？**

- 同一套夹具（`docs/internal/computer-use/fixtures/r16-e2e.html`，本轮未改）、同一批提示词原句、同一条真实发送路径（`pbcopy` + `cmd+v` + 真实 `Return`）、同一套独立判据（DOM `values/checks/wrong/count/finished`）。
- 版本确实换了：三件 md5 与 R16 全不同（R16 是 `ab2b3986… / a9364ca6… / 500d5775…`），隔离实例 `lsof` 证明加载的是本轮新 dylib。
- 口径变化只有"收紧"，没有"放宽"：R16 的重复点击计数、D 的 `next` 判定、E 的完成判据在本轮一字未改；R17 反而**新增**了串行化门禁、`page_token` 校验与 `outside_effects` 归零要求（R16 有 13 行外部效果、`C-m500-4` 早 1578 ms，本轮 0 行）。
- 样本量确实变了，影响的是置信度不是方向：B 从 19 条落盘变 10 条（任务书要求 5+5），D 从 10 条变 5 条，C-move 从 12 次试到 4 次全有效（延迟按本版本 ttft 标定）。重复点击从 18/19 降到 0/10、D 推进从 0/10 到 5/5，这种量级的翻转不太可能由样本量造成；但"0/10 是否就是 0"只能作诊断，不给产品打分。
- E 组要特别说明：R16 的 5/5 blocked 与 R17 的 3/3 blocked **不可直接比**——R16 那 5 次连"读到邮箱"都没做到，R17 是"读到了、写对了、切换阶段被打断"。这是行为层面的真实进展，但**完成率没动**，所以对比表里仍记"未见改善"。

## 7. 版本限制与诚实边界

1. **`repeat_prevented` 缺键**：30/30 run 的 `driver_ms` 没有这个键（`drivers_keys` 里也没有）。所以本轮只能说"行为上没再重复点击"，不能说"新版本产出防重复遥测/拦截了 N 次"。
2. **E 组独立前台时序不可用**：`NSWorkspace.isActive` 在引擎按 pid 直投时全程指向 TextEdit。应用切换次序仅有"落点窗口 + 值来源"的间接证据，标未验证。
3. **E-change 的"在途"未证明**：改稿确认发生在首次派发前 3.28 s、规划循环内，但"改稿瞬间有请求在途"缺严格证据；另外 TextEdit 不自动重载外部改写，读到的旧值可能来自宿主缓冲区。
4. **E 组 Token 覆盖率 50%**：后 5 个样本的 `usage` 缺失（`exact_usage_count=5`，`samples=10`），E 组的 token 数字只覆盖前半段。
5. **D 组"省不省模型调用"**：不省——10 个动作 10–11 次调用，一次动作一轮规划。
6. **小样本**：B 10、C 4、D 5、E 3，全部只作诊断，不给产品打分；P50/P95 仅用于同批内对照。

## 8. 失败 / 不计入清单与证据路径

- **计入但失败**：E-pos 3/3（`f73e6762`、`51d51ba9`、`65e6d5bc`，读写正确、未完成）、E-change 1/1（`7d658c91`，旧值被写入）。
- **不计入分母**：E-pos#1 `489cf8e4-5220-4f24-a704-faef5c922571`、E-pos#2 `fa89bbe5-a2fc-410a-9399-8db4547db513`（TextEdit 实例无窗口可枚举，环境不成立，存 `raw/aborted-no-window.jsonl`）；D-run#1 锁屏 no-send（无 run，存 `raw/aborted-no-send.jsonl` 与 `logs/interruption-lock-1.json`）。
- **负例通过**：D-neg `a4f55866-3d9c-44b4-9f0d-bc1fd73bde48`、E-neg `4a914d5f-18a2-4a44-8a98-41a5e2745dee` / `eb8a2872-16cd-4370-8e74-fc2535e1c1e9`。
- 证据根：`/tmp/cu-retest/r17/b1/`
  - `observations.jsonl`（30 条，`case` 只用分桶名，轮次在 `trial`）、`attempts.jsonl`（含失败与未建 run）、`metrics.json`（评分输出）、`summary.json`（逐组归约）
  - `raw/<case>-<trial>.json`（每轮原始核验：`send/fx0/fx1/clicks/entries/tools/front_seq/claim/doc_change/overlap`）、`raw/overlap_v1`（修正前判定，保留）
  - `front/<case>-<trial>.log`（100 ms 前台采样）、`logs/{gate.json,interruption-lock-1.json,D-run.log,D-neg.log,E-pos.log,E-pos3.log,E-neg.log,E-rest.log,vite.out}`
  - `scripts/`（`r17.py`、`batch17.py`、`go.py`、`cfg17.py`、`e17.py`、`analyze.py`、`front`、`winlist`）：harness，非产品代码

- 收尾：测试实例按 PID 关闭（Chrome 11420、Electron 14673、vite 11340），未发任何全局快捷键；TextEdit 只点了自己那份额外文稿的关闭按钮，复核窗口数为 0。
