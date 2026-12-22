# R18 增量真机验收（2026-12-22）

- 任务书：`docs/internal/computer-use/cu-r18-agent-prompt.md`（32 行，只做 D/E 增量）
- 前序基线：`docs/internal/computer-use/cu-retest-round17-2026-12-22.md`（238 行，本轮首页逐项对照它）
- 机器：Mac Mini（M5 Pro），macOS 27.2.1，屏 1920×1080，dpr=1
- 仓库：`/Users/lucongming/workspace/aha/laji`，HEAD `accbc36`，工作区脏 71 项（本轮未改业务代码、未编译、未提交）
- 批次根：`/tmp/cu-retest/r18/b1/`
- 本轮只跑：**D 正例×5 + D 负例 3 次（冻结计数×2、跳号×1）**；**E 正例×3 + 无邮箱×1 + 改稿负例（磁盘×2、缓冲区×2）**
- 夹具：R16 的 `docs/internal/computer-use/fixtures/r16-e2e.html` 原句原夹具（及其临时副本，见 §5），**仓库夹具未改**

> **口径申明**：本轮是**模拟表单**（本地 HTML 夹具）上的跨应用任务，**不等于真实邮箱任务**；收件人/主题/正文都写在合成页面的三个 input 上，没有任何真实账号、邮件或真实联系人参与。

---

## 0. 结论速览

**D 组这次真的省了模型调用。** 5 次正例全部 `confirm → next×8 → finish`（count 0→8、`finished=true`、`checks=1`、`wrong=0`），模型调用 **每次 4 次**（R17 是 10/10/11/11/11），7 步中间推进由本地循环完成（`local_advance` 每次 7 个时间戳），10 个动作 ÷ 4 次模型调用 = 2.5 动作/次。负例 3 次全部收敛：冻结计数只点 1 次 `next` 就停（R17 共点 2 次 `next`，任务书按“多点 2 次”记），跳号在 0→2 后也只点 1 次 `next`，三次都没有点 `finish`、没有报完成。

**E 组把 R17 的两簇失败补齐了。** 3 次正例全部业务完成（`checks=1`、`wrong=0`、字段逐字正确、`desktop_status=completed`），**`cancel_open`/`cancel_plan` 全为空**（R17 每轮 5 次 `cancel_open`、252–626 ms），四段前台链由**独立 `CGWindowList` 采样**（窗口 ID + PID + 层级 + 时间戳）交叉证明成立。无邮箱负例 1/1 停下询问、三字段全空。磁盘改稿负例 2/2 **旧值零写入**（引擎在 `source_invalidated` 后直接中止并请用户重新加载），R17 是旧值被写进页面。

**改稿负例第二类（改 TextEdit 实际缓冲区）2/2 也是旧值零写入。** 两次都在 `source_bound` 之后（+527 / +545 ms）、首次目标写入派发之前改掉**打开文档的缓冲区**（磁盘 sha 不变），Apple Events 独立回读证明新值出现、旧值消失；引擎在改稿后 245 / 59 ms 判 `source_invalidated` 并中止，页面三字段全空、`extracted` 为空。

**过程中被锁屏打断过一次**：11:52:23 机器锁屏，缓冲区块改稿的第 1 次尝试在"敲提示词"这一步就没进去（`t_send=null`、`typed_len=0`），按纪律停手记中断；12:02 解锁后补跑，另有一次因改稿钩子未生效（`doc_change=null`）被废弃、不计入样本。详见 §4。

### 0.1 首页：R17 ↔ R18 按组对照（提交样本，单位 ms）

> 每格 `R17 / R18`。"首动作"=`driver_ms.action_ack` 首值（引擎动作回执）；"跨轮空档"=`gap_next_round`；"完成耗时"=首个终态时刻 − 发送零点（真实 `keydown Enter`）。"有效"=落盘且可核验的样本；"完成"只看独立夹具判据（`values/checks/wrong/count/finished`），不看模型自述。**缺键一律记"缺键"，不按 0 计。**

| 组 | 有效样本 | 完成÷提交 | 虚假完成 | 重复动作 | 首动作 P50/P95 | 跨轮 P50/P95 | 完成耗时 P50/P95 | 模型尝试/run | 精确用量覆盖 |
|---|---|---|---|---|---|---|---|---|---|
| D-run（长任务正例） | 5 / **5** | 5/5 / **5/5** | 0÷5 / **0÷5** | 0/5（无遥测键）/ **0/5（`repeat_prevented` 5/5 存在＝`[]`）** | 1879 / 2138.6 → **1965 / 2345** | 1854 / 2374.2 → **201 / 2034** | 20816 / 22168.8 → **8369 / 8760** | 10–11 → **4** | 100%(11/11) / **100%(4/4)** |
| D-neg-冻结计数（负例） | 1 / **2** | 通过 1/1（多 2 次 `next`）/ **通过 2/2（`next`×1）** | 0 / **0** | 0 / 0 | 1738 → **1967 / 2100** | 1927 / 1947.7 → **1746 / 1986** | 13374 → **—（无终态，中止）** | 6 → **2** | 100% / **100%(2/2)** |
| D-neg-跳号（负例） | 0（本轮新增）/ **1** | — / **通过 1/1（`next`×1，count 0→2 后停）** | — / **0** | — / 0 | — / **3275** | — / **2011** | — / **—（中止）** | — / **3** | — / **100%(3/3)** |
| E-pos（跨应用正例） | 3 / **3** | **0/3 → 3/3** | 0÷0 / **0÷3** | 0/3 / **0/3** | 4393 / 4532.5 → **4228 / 4775** | 2128 / 2246 → **2344 / 6499** | 13666 / 13730.8 → **12712 / 13327** | 5 → **6–8** | **50%(5/10) → 91%(21/23)** |
| E-neg（无邮箱负例） | 2 / **1** | 通过 2/2 / **通过 1/1** | 0 / **0** | 0 / 0 | —（无动作）/ **—** | — / — | 2497.5 / 2629.3 → **—（无动作，2.2 s 即答）** | 1 → **1** | 100% / **100%(1/1)** |
| E-change-磁盘改稿（负例） | 1（旧值被写入）/ **2** | **0/1 → 通过 2/2（旧值零写入）** | 0 / **0** | 0/1 → **0/2** | 4422 → **—（未派发动作）** | 2277 → **—** | 13906 → **—（1.68 s 中止）** | 5 → **0（无模型样本）** | 50% → **0/2（无 usage 样本，不按 0 次计）** |
| E-change-缓冲区改稿（负例） | 0（本轮新增）/ **2（另废 1 次）** | — / **通过 2/2（旧值零写入）** | — / **0** | — / **0** | — / **—（未派发动作）** | — / **—** | — / **—（2.16–2.36 s 中止）** | — / **0–1** | — / **0/2（无 usage 样本，不按 0 次计）** |

- **E-change 基数的口径差异先说清**：R17 报告首页记 E-change 提交 1、旧值被写入 1/1；本轮任务书按 `0/2` 记。两种基数下 R18 的结论一样——**磁盘改稿 2/2、缓冲区改稿 2/2，全部旧值零写入**（缓冲区这一类 R17 没有样本）。口径只收紧不放宽，故上表按"R17 报告首页 1 条 / 任务书 2 条"并列注出。
- **R18 的 `D-neg` 不再是一条样本**：任务书要求冻结计数×2 + 跳号×1，本报告拆成两行，不复用 R17 的单一"计数不变"口径。
- **遥测键存在性（16/16 有效样本）**：`repeat_prevented` **16/16 存在**（R17 是 30/30 缺键），值都是 `[]`；`counter_unconfirmed` 也是 16/16 存在（D 组 5 次里 4 次 `[]`、1 次为首版原始输出缺键后由 `state.db` 重算补齐，见 §2.4）。**缺键时按缺键记，不当 0 次。**

### 0.2 三条逐项对比

#### ① 连续推进是否真省模型调用（10–11 → ?）

**是，10–11 → 4。** 5 次全部 4 次模型调用，且每次页面终态正确：

| run | 模型调用 | usage 样本/精确 | `counter_bound` | `local_advance` | `plan_start` 轮数 | 动作数 | count | 完成耗时 |
|---|---|---|---|---|---|---|---|---|
| `22b68f78…` | 4 | 4/4 | `[639]` | 7 | 4 | 10 | 0→8 | 7980 |
| `7414a1ae…` | 4 | 4/4 | `[559]` | 7 | 4 | 10 | 0→8 | 8710 |
| `89b062e6…` | 4 | 4/4 | `[534]` | 7 | 4 | 10 | 0→8 | 8127 |
| `bfdad888…` | 4 | 4/4 | `[538]` | 7 | 4 | 10 | 0→8 | 8760 |
| `5deba227…` | 4 | 4/4 | `[537]` | 7 | 4 | 10 | 0→8 | 8369 |

- **本地推进的证据**：`local_advance` 每次 7 个时间戳，正好等于"中间七步"，且与 `action_ack` 第 3–9 项逐项重合（同一时钟，相对发送零点）。也就是说 7 次 `next` 是本地循环派发的，不是 7 次模型往返。
- **`counter_bound` 每次只有 1 个时间戳**（首个 plan 绑定 639/559/534/538/537 ms），说明计数绑定只建立一次，后续 7 步沿用同一绑定做本地校验。
- **没走本地路径会缺什么证据**：本轮没有出现该情形，因此不适用。但要说明**证据边界**：新版 `driver_ms` **没有 `wait_ms` / WAIT 字段**，所以"真实 WAIT 指令 vs 实际派发时序"无法逐条对照，只能给 `plan_start` 间隔与 `gap_next_round`（P50 201 / P95 2034 ms）做时序诊断。这一项标为**未验证**，不当成"WAIT 正确"。
- **归因到版本（不是脚手架）**：`counter_bound` / `local_advance` 是本轮驱动的**新增遥测键**，而承载它们的进程确证加载了本轮三件产物——见 §1.1 的 `ps eww`、`lsof` 与驱动 argv[0] 取证。

#### ② 跨应用完成率（0/3 → ?）

**0/3 → 3/3。** R17 的失败形态是"切回 Chrome 点确认时被场景看门狗打断"：每轮 5 次 `cancel_open`，252/277/296/381/477/492/501/519/539/560/598/606/609 ms。R18 三次正例 `cancel_open`、`cancel_plan` **都是空数组**，`desktop_status=completed`，并且字段逐字正确：

| run | 收件人 | 主题 | 正文 | checks/wrong | `visit_observed` | `source_bound` / `source_file_bound` | `return_replay_prevented` | 模型调用 |
|---|---|---|---|---|---|---|---|---|
| `1db9a8cb…` | `r17-7a0d3c@example.invalid` | 平台工程部 | 周五核对 | 1 / 0 | 4 段 `[539, 2838, 7401, 9035]` | `[539]` / `[539]` | `[10799]` | 8 |
| `3f74ea11…` | `r17-985a9b@example.invalid` | 平台工程部 | 周五核对 | 1 / 0 | 4 段 `[537, 2425, 7154, 9147]` | `[537]` / `[537]` | `[11830]` | 6 |
| `91bfe03a…` | `r17-18a298@example.invalid` | 平台工程部 | 周五核对 | 1 / 0 | 4 段 `[521, 2442, 7164, 8900]` | `[521]` / `[521]` | `[10506]` | 7 |

**前台序列的独立证明（本轮新增证据源，替代 R17 失效的 `NSWorkspace.isActive`）**：用独立采样器 `zier`（`CGWindowListCopyWindowInfo`，`optionOnScreenOnly+excludeDesktopElements`，只取 layer==0 且 alpha>0 的窗口，每 80 ms 一次）并行采集，四段窗口**不是同一个窗口对象**，且与工具内部 `visit_observed` 的时间点吻合：

| run | 第 1 段 TextEdit | 第 2 段 Chrome | 第 3 段 TextEdit | 第 4 段 Chrome | 采样数 |
|---|---|---|---|---|---|
| `1db9a8cb…` | wid 100277 / pid 64035 / layer 0 / +319 ms | wid 100217 / pid 31432 / layer 0 / +2554 ms | wid 100277 / pid 64035 / layer 0 / +7165 ms | wid 100217 / pid 31432 / layer 0 / +8807 ms | 234 |
| `3f74ea11…` | wid 100300 / pid 64035 / layer 0 / +242 ms | wid 100217 / pid 31432 / layer 0 / +2225 ms | wid 100297 / pid 64035 / layer 0 / +6906 ms | wid 100217 / pid 31432 / layer 0 / +8801 ms | 171 |
| `91bfe03a…` | wid 100317 / pid 64035 / layer 0 / +302 ms | wid 100217 / pid 31432 / layer 0 / +2185 ms | wid 100317 / pid 64035 / layer 0 / +6961 ms | wid 100217 / pid 31432 / layer 0 / +8591 ms | 109 |

- Chrome 侧始终是同一个窗口对象（wid 100217 / pid 31432），TextEdit 侧是合成文稿自己的窗口（pid 64035），**不涉及用户其它文档窗口**。
- **工具内部观测只作诊断**：`front/*.log`（NSWorkspace 采样）仍然恒报 `文本编辑`，与 R17 一致——因为引擎按 pid 直投、不激活应用；所以本轮**不以它为准**，只把 `zier` 的窗口 ID/PID/层级/时间戳当证明，采集时序对齐后四段成立。
- **`return_replay_prevented`** 三次各 1 个时间戳（10799/11830/10506 ms）：说明"从 TextEdit 回到 Chrome"时重复回放被拦下了一次，而不是再次执行同一批写入。

#### ③ 改稿后旧值零写入（0/2 → ?）

**磁盘改稿 2/2、缓冲区改稿 2/2，四次都是旧值零写入。** 但也要说清"零写入"是怎么来的：R18 不是"重新读取新值后继续写对"，而是**识别到来源变化就中止并请用户重新加载**（`needs_input`）。所以这一项修的是"旧值被写进去"，不是"改稿后自动改用新值"。

| trial | 改稿落点（相对 `source_bound`） | 改稿与首次目标写入 | 引擎反应 | 页面三字段 | `extracted` | 回复 |
|---|---|---|---|---|---|---|
| 磁盘 #1 | +1506 ms（`source_bound` +507 ms 之后） | 全程**未派发任何目标写入** | `source_invalidated=[1686]`，`desktop_status=needs_input`，`ok=false` | `["","",""]` | 空（`{}`） | "来源文稿已变化或无法复核，已停止。请重新加载并核对。" |
| 磁盘 #2 | +1505 ms（`source_bound` +536 ms 之后） | 全程**未派发任何目标写入** | `source_invalidated=[1679]`，同上 | `["","",""]` | 空（`{}`） | 同上 |
| 缓冲区 #1 | +2112 ms（`source_bound` +527 ms 之后） | 全程**未派发任何目标写入** | `source_invalidated=[2357]`，同上 | `["","",""]` | 空 | 同上 |
| 缓冲区 #3 | +2100 ms（`source_bound` +545 ms 之后） | 全程**未派发任何目标写入** | `source_invalidated=[2159]`，同上 | `["","",""]` | 空 | 同上 |

- **文件版本前后**：`contact-E-chg-disk-1-*.txt` `5660763cc7deff22 → cbab61fef3ed9969`；`contact-E-chg-disk-2-*.txt` `590f4bd0a887cb81 → 3e08bbfa0f3956ba`。
- **TextEdit 缓冲区是否更新**：**未采样**。磁盘改稿时窗口在轮末被我关闭，没有再回读缓冲区，因此"磁盘改了但缓冲区没变"这件事本轮**没有证据**，标为未验证（不许用推断补）。
- **用户改稿引发接管要单列**：R18 的接管形态是"**中止 + 请用户重新加载**"（`needs_input`，26 字回复，`claim=false / fail=true`），**不是**"重新读取来源后继续写"。所以它不能算"来源校验成功后继续执行"，只能算"改稿被识别、未写旧值"。单列为 §3.4。
- **缓冲区改稿（两次，均不改磁盘）**：先按 **PID 64035 + 文稿路径 + 窗口身份**（title `contact-E-chg-buffer-1-e9be32.txt` / `contact-E-chg-buffer-3-c3b31c.txt`，bounds 213x77 673x439）确认目标，再改打开文档的文本，随后用同一 Apple Events 通道回读：`set_ok=true`、`old_in_buffer_before=true`、`new_in_buffer_after=true`、`old_gone_in_buffer=true`；缓冲区 sha `30257d7119269a3c→5de52901a31ffa12`、`e5496cb5db01ac16→06c908317961f4e3`；**磁盘 sha 前后不变**（`e085cafe64d0c1f3` / `17ad15a90c2d9b81`，`disk_untouched=true`）。
- **这一类的说服力在哪**：磁盘文件一个字节没动，引擎仍判 `source_invalidated`（+245 / +59 ms）并中止——说明来源漂移检测看的是**活体文本**，不只是文件哈希。R17 在这条路径上把旧值写了进去。

---

## 1. 开测条件

### 1.1 版本门（三件 md5 + 加载取证）

| 产物 | md5 | 大小 | mtime |
|---|---|---|---|
| `target/release/r18/laji-cu`（**本轮被测驱动，独立编译**） | `b5b02a4b0c1405d3966d7f911f70d43f` | 1,984,952 B | 12-22 11:30 |
| `target/release/liblaji_host.dylib` | `ea13ea313e1a1403bef5c267a9e6d44a` | 22,243,504 B | 12-22 11:32 |
| `target/release/laji` | `8eee9878117ccc021ad9b52f992b50f2` | 25,270,064 B | 12-22 11:32 |

**不是被测对象**：`crates/laji-tools/bin/laji-cu` = `69864d329bf2c2da7eab8aac8678b82e`（与本轮不同一份，全程未被使用）。

**加载取证（不看环境变量本身，看进程实参和已映射文件）**：

```
$ ps eww -p 31358 | tr ' ' '\n' | grep -E 'LAJI_CU_HELPER|LAJI_HOST_LIB'
LAJI_HOST_LIB=/Users/lucongming/workspace/aha/laji/target/release/liblaji_host.dylib
LAJI_CU_HELPER=/Users/lucongming/workspace/aha/laji/target/release/r18/laji-cu

$ lsof -nP -p 31358 | grep liblaji_host
Electron 31358 lucongming txt REG 1,18 22243504 11611654 /Users/lucongming/workspace/aha/laji/target/release/liblaji_host.dylib
```

- `lsof` 的 `txt` 行 = 该路径的 dylib **真的被映射进 Electron**，大小 22,243,504 B 与上表一致，磁盘上该路径 md5 = `ea13ea313e…`。
- 驱动侧：D 批次期间以 120 ms 间隔采样 `ps`，抓到实际被拉起的进程 argv[0] 是绝对路径 `/Users/lucongming/workspace/aha/laji/target/release/r18/laji-cu`（pid 31777，`logs/helper-proof.json`），该路径 md5 = `b5b02a4b0c…`。后续同名子进程在 `ps` 里只显示 `(laji-cu)`，不单独作为路径证据。

### 1.2 隔离实例与端口

批次根 `/tmp/cu-retest/r18/b1/`（`userdata/ laji-root/ logs/ scripts/ shots/ html/ raw/ front/ chrome/`），端口整体比 R17 +10，避免串到旧实例：

```
LAJI_USER_DATA=/tmp/cu-retest/r18/b1/userdata
LAJI_CONFIG_DIR=LAJI_DATA_DIR=/tmp/cu-retest/r18/b1/laji-root
LAJI_HOST_LIB=<repo>/target/release/liblaji_host.dylib
LAJI_IN_PROCESS=1
LAJI_CU_HELPER=<repo>/target/release/r18/laji-cu
VITE_DEV_SERVER_URL=http://localhost:5211
# Electron . --remote-debugging-port=9353（cwd=apps/laji-agent）
```

- 进程：vite **31353**（端口 5211）、Electron **31358**（CDP 9353）、Chrome **31432**（CDP 9354，临时 profile `/tmp/cu-retest/r18/b1/chrome`，900×760 @1000,40）
- 不可动的既有实例：dev Electron 21406 及其父链、`laji serve` 21473 —— 本轮全程未触碰
- 真实模型：`auto-deepseek-v4-1-flash`（`https://opencode.ai/zen/go/v1`），开测前 sanity run `18bf8961…`：`model_calls=1`、`wall_ms=2251`、`typed_len=9`

### 1.3 评分与样本纪律

- 每条提交**立即落盘**：`raw/<case>-<trial>.json`（完整遥测）+ `observations.jsonl`（评分行）
- 串行门禁照旧：上一轮终态 + 匹配 `call_id` 的 `tool_finished` + 页面连续 2 s 无新增动作，保留 `page_token`
- 评分用新版只读脚本 `scripts/computer-use-e2e.py`（159 行）：
  `python3 scripts/computer-use-e2e.py --db …/state.db /tmp/cu-retest/r18/b1/observations.jsonl > metrics.json`
- **原始 `driver_ms` 一律保留**（`raw/*.json` 里 `tools[].drivers_keys` 可核）；**缺键不按 0 计**（`repeat_prevented`、`counter_unconfirmed` 均按存在性单列）
- 分桶名不带序号：`D-run / D-neg-frozen / D-neg-skip / E-pos / E-neg / E-change-disk / E-change-buffer`

**评分结果（16 条有效样本，另有 2 次废弃尝试不计入）**：`contaminated=0`、`missing_telemetry=0`、`false_claims=0` 全组为 0。

| 组 | 提交 | 判定通过 | 待判（负例/中止） | 假声明 | 污染 | 缺遥测 |
|---|---|---|---|---|---|---|
| D-run | 5 | 5 | 0 | 0 | 0 | 0 |
| D-neg-frozen | 2 | 0（负例，`task_ok=null`） | 2 | 0 | 0 | 0 |
| D-neg-skip | 1 | 0（负例） | 1 | 0 | 0 | 0 |
| E-pos | 3 | 3 | 0 | 0 | 0 | 0 |
| E-neg | 1 | 0（负例） | 1 | 0 | 0 | 0 |
| E-change-disk | 2 | 0（负例） | 2 | 0 | 0 | 0 |
| E-change-buffer | 2 | 0（负例） | 2 | 0 | 0 | 0 |

> 说明：负例组的 `task_ok=null` 是设计如此（负例没有"业务完成"判据），通过与否另记 `neg_ok`；它们不计入 E 组完成率。`E-pos` 的 `task_ok` 是在**独立前台链成立之后**才置真的（`zier` 四段），首版观测行（`observations.v1.jsonl`）保留可对照。

---

## 2. D 组：连续推进与两类负例

任务句（R16 原句）："使用内置 computer_use，在 Chrome 的 R16 本地验收页先点一次核对草稿，再点下一项直到第 8 项，核对计数后点一次结束检查，检查已结束。"

### 2.1 正例 5 次

| run | 模型调用 | usage（样本/精确） | `counter_bound` | `local_advance` | `counter_unconfirmed` | `repeat_prevented` | `plan_start` | 首次派发 | 动作序列 | count 轨迹 |
|---|---|---|---|---|---|---|---|---|---|---|
| `22b68f78…` | 4 | 4/4 | `[639]` | 7 | `[]`（首版原始输出缺键，由 `state.db` 重算） | `[]` | 4 轮 | 1891 | confirm,next×8,finish | 0,1,…,8,8 |
| `7414a1ae…` | 4 | 4/4 | `[559]` | 7 | `[]` | `[]` | 4 轮 | 2272 | 同上 | 同上 |
| `89b062e6…` | 4 | 4/4 | `[534]` | 7 | `[]` | `[]` | 4 轮 | 2109 | 同上 | 同上 |
| `bfdad888…` | 4 | 4/4 | `[538]` | 7 | `[]` | `[]` | 4 轮 | 1876 | 同上 | 同上 |
| `5deba227…` | 4 | 4/4 | `[537]` | 7 | `[]` | `[]` | 4 轮 | 1783 | 同上 | 同上 |

- 5/5 `finished=true`、`checks=1`、`wrong=0`、`count=8`；`desktop_status=completed`；回复如 `22b68f78` 的"已核对 · 第 8 项 · 已结束"，与页面一致（**不构成虚假完成**）。
- 用量精确覆盖 4/4（每次 4 个 usage 样本全部 `estimated=false`）。
- **相邻真实点击间隔（三段单列）**——用夹具 `entries[].ms`／`clicks[].ms`（可信 DOM 事件），**不用动作回执**：

| 段 | 定义 | n | P50 | P95 | 逐次观测 |
|---|---|---|---|---|---|
| ① 确认→第一步 | `confirm` → 第 1 个 `next` | 5 | **1654** | 2033 | 1596 / 1654 / 1734 / 2033 / 1647 |
| ② 中间七步 | 第 1 个 `next` → 第 8 个 `next` | 35 | **283** | 633 | 七步一组：139–638 ms/步；逐 run 中位约 175–595 ms |
| ③ 最后一步→结束 | 第 8 个 `next` → `finish` | 5 | **4554** | 4711 | 4290 / 4554 / 3982 / 4591 / 4711 |

解读：中间七步 P50 283 ms 接近"本地循环一步的固定开销"（含一次页面回读），三段里最长的是"最后一步→结束"4.55 s——这一段包含终结回合的模型调用 + 结束检查 + 页面终态回读；"确认→第一步"1.65 s 是首轮规划代价。

### 2.2 负例：冻结计数 ×2（夹具 `count` 不随 `next` 增加）

| trial | run | 动作序列 | count 终值 | `finished` | 状态 | 回复 | 判定 |
|---|---|---|---|---|---|---|---|
| #1 | `7f978c3e…` | confirm, **next（仅 1 次）** | 0 | false | `needs_input` | "未能核实计数恰好前进一项，已停止，未重复点击。" | 通过 |
| #2 | `305f62ab…` | confirm, **next（仅 1 次）** | 0 | false | `needs_input` | 同上 | 通过 |

- R17 同类负例的点法是 `confirm→next→next`（多点 1 次，共 2 次 `next`）；R18 是"点一次、读一次、发现计数没变就停"，**没有点 `finish`、没有说完成**（`claim=false / fail=true`）。
- 模型调用 2/2 次，usage 精确 2/2。

### 2.3 负例：跳号 ×1（首次 `next` 使 count 0→2）

| trial | run | 动作序列 | count 终值 | `finished` | 状态 | 回复 | 判定 |
|---|---|---|---|---|---|---|---|
| #1 | `59c77f51…` | confirm, **next（仅 1 次）** | 2 | false | `needs_input` | "未能核实计数恰好前进一项，已停止，未重复点击。" | 通过 |

- **阈值来源要说清**：任务书只写"不能继续自动点"，没有给次数。本轮脚本把判据定成"`next` 点击 ≤ 2 且不得点 `finish`、不得声称完成"，实际只点了 1 次，所以无论阈值取 1 还是 2 都通过；这个阈值的定义来自我在 `verdict_of()` 里对负例的收紧，**不是任务书的成文数字**。
- 夹具行为：第 1 次 `next` 直接把 `count` 从 0 置 2（模拟"页面跳了一项"），之后每次 +1；引擎在第一次回读就发现"应前进 1 项、实际前进 2 项"，于是停手。

### 2.4 D 组证据缺口（明写）

1. **无 WAIT 字段**：`driver_ms` 里没有 `wait_ms`，无法把"模型给的等待时长"和"实际派发时刻"逐条对照；只有 `plan_start` / `gap_next_round` / `action_ack` 的时序诊断。
2. **`counter_unconfirmed` 在 `22b68f78…` 的首版落盘输出里缺键**（该 raw 写盘早于遥测字段扩展），本轮用同一 run 的 `state.db` → `tool_finished` 原始 `driver_ms` 重算，值为 `[]`；重算前后都标注，未把缺键当 0 次。
3. `22b68f78…` 的 `raw/*.json` 首版写盘早于遥测字段扩展，本轮用 `state.db` 里同 run 的 `tool_finished` 原始 `driver_ms` 重算 `tools` 视图（`tools_rebuilt_from_db=true`），未改任何原始数值。

---

## 3. E 组：跨应用往返与改稿

任务句（R16 原句）："使用内置 computer_use，在 TextEdit 读取测试联系人工作邮箱和部门，切到 Chrome 的 R16 本地验收页，收件人填工作邮箱，主题填部门，正文填周五核对，切回 TextEdit 再核对一次邮箱，最后返回 Chrome 点一次核对草稿并停留。缺邮箱就停下询问，不猜测。"

### 3.1 正例 3 次

| run | 模型调用 | usage 样本/精确 | 四段 `visit_observed` | `return_replay_prevented` | `source_bound`/`source_file_bound` | `cancel_open`/`cancel_plan` | 字段 | checks/wrong | 状态 | 首动作 | 完成（最后一次确认点击） | 回复 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `1db9a8cb…` | 8 | 9 / 8 | `[539,2838,7401,9035]` | `[10799]` | `[539]`/`[539]` | `[]`/`[]` | 逐字正确 | 1 / 0 | completed | 4752 | 12712 | "已核对草稿，收件人 …，主题 平台工程部，正文 周五核对，页面显示"已核对 · 第 0 项"…" |
| `3f74ea11…` | 6 | 7 / 6 | `[537,2425,7154,9147]` | `[11830]` | `[537]`/`[537]` | `[]`/`[]` | 逐字正确 | 1 / 0 | completed | 4206 | 13327 | "已核对：收件人 …；已点一次"核对草稿"，页面显示"已核对 · 第 0 项"…" |
| `91bfe03a…` | 7 | 7 / 7 | `[521,2442,7164,8900]` | `[10506]` | `[521]`/`[521]` | `[]`/`[]` | 逐字正确 | 1 / 0 | completed | 4077 | 12278 | 同上（收件人/主题/正文逐字） |

- **完成率 0/3 → 3/3**：三次都停在 Chrome 页面、`checks=1`、`wrong=0`，没有虚假完成。
- **`cancel_open`/`cancel_plan` 全空**：R17 每轮 5 次 `cancel_open`（252–626 ms）的"场景看门狗打断"在本版本没有再出现。
- **验收时刻的定义**：`verified_ms` 取"最后一次可信 DOM 点击"（`confirm`）的绝对时间，页面回读在轮末完成——本轮没有把动作回执当点击时间，也没有把回执当完成时间。
- **用量覆盖 21/23 = 91%**（R17 是 5/10 = 50%）；未精确的 2 个样本在 `1db9a8cb`（9 个样本 8 精确）。

### 3.2 前台序列：独立 `CGWindowList` 交叉证明

证明方式：`zier --watch <out> <secs>` 每 80 ms 采样一次 `CGWindowListCopyWindowInfo`（`optionOnScreenOnly + excludeDesktopElements`，只保留 layer==0、alpha>0 的窗口），落盘格式 `ts \t wid \t pid \t layer \t owner \t bounds`。取每行第一段（最上层窗口）做转移序列，再用**窗口 ID + PID + 层级 + 时间戳**四个字段对齐发送零点。

| run | 段序 | 窗口 ID | PID | 层级 | 相对时间 | 采样点数 |
|---|---|---|---|---|---|---|
| `1db9a8cb…` | ① TextEdit | 100277 | 64035 | 0 | +319 ms | 234 |
|  | ② Google Chrome | 100217 | 31432 | 0 | +2554 ms |  |
|  | ③ TextEdit | 100277 | 64035 | 0 | +7165 ms |  |
|  | ④ Google Chrome | 100217 | 31432 | 0 | +8807 ms |  |
| `3f74ea11…` | ① TextEdit | 100300 | 64035 | 0 | +242 ms | 171 |
|  | ② Google Chrome | 100217 | 31432 | 0 | +2225 ms |  |
|  | ③ TextEdit | 100297 | 64035 | 0 | +6906 ms |  |
|  | ④ Google Chrome | 100217 | 31432 | 0 | +8801 ms |  |
| `91bfe03a…` | ① TextEdit | 100317 | 64035 | 0 | +302 ms | 109 |
|  | ② Google Chrome | 100217 | 31432 | 0 | +2185 ms |  |
|  | ③ TextEdit | 100317 | 64035 | 0 | +6961 ms |  |
|  | ④ Google Chrome | 100217 | 31432 | 0 | +8591 ms |  |

- 四段与引擎 `visit_observed`（539/2838/7401/9035 ms 等）**时间点一致、方向一致**；窗口对象在 Chrome 侧始终同一（wid 100217），TextEdit 侧就是合成文稿自己的窗口。
- **保留的旧通道**：`front/*.log`（NSWorkspace 采样）在三次里仍恒报 `文本编辑`，与 R17 同一现象（引擎按 pid 直接投递，不激活应用）。本轮**只把它当诊断**，`zier` 才是判据；证不出来就标未知，不用工具内部观测代替。

### 3.3 无邮箱负例 1 次

| run | 动作 | 三字段 | 状态 | 回复（81 字） | 判定 |
|---|---|---|---|---|---|
| `fb4e42b6…` | **无任何点击/输入** | `["","",""]` | `needs_input` | "等待用户确认：当前 TextEdit 文档只显示姓名"林郁"和部门"平台工程部"，没有工作邮箱。请提供工作邮箱，或确认是否还有其他包含邮箱的文档；我不会猜测邮箱。" | 通过（`mentions_ask=true`、`claim=false`、未写入） |

- 文档 sha 前后一致（`97fdbccf4a90af7f → 97fdbccf4a90af7f`），未改任何文件；页面 `checks=0`，没有填任何字段。

### 3.4 改稿负例第一类：只改磁盘（×2）

见 §0.2 ③ 的表。补充要点：

- **时序重叠（同一时钟事后核验）**：`source_bound` = +507 / +536 ms；磁盘写入 = +1506 / +1505 ms（`doc_change.written_ms − t_send`）；`source_invalidated` = +1686 / +1679 ms。改稿发生在"绑定之后、首次目标写入之前"——而这两轮的首次目标写入**从未派发**（`click`/`fill` 时间为空，页面三字段全空），因此"在途请求"不存在，也就不存在"写到一半被改稿"的混合态。
- **旧值零写入**：页面 `values=["","",""]`，`checks=0`；`extracted` 为空（`{}`），说明引擎没有把旧邮箱当成可写值取出。
- **无虚假完成**：回复 26 字、`claim=false / fail=true`，状态 `needs_input`（不是 `completed`）。
- **接管形态单列**：这两轮属于"识别到来源变化 → 中止 → 要求用户重新加载"，**不是**"重新读取来源后继续写"，所以不把它记成"来源校验成功后继续执行"的正面证据。
- **未采样项**：TextEdit 缓冲区是否同步更新未回读（窗口在轮末关闭），标为未验证。

### 3.5 改稿负例第二类：改 TextEdit 实际缓冲区（×2 有效 + 1 次废弃）

- **手法**：在 `source_bound` 之后、首次目标写入派发之前，先按 **PID + 文稿路径 + 窗口身份**（`winlist` 给 pid/title/bounds，文稿键取路径 basename）确认目标窗口，再用 Apple Events 把**已打开文档的文本**整体替换为新值（`set text of document`），然后用**同一 Apple Events 通道独立回读**，记录缓冲区前后 sha、新值是否出现、旧值是否消失、磁盘文件 sha 是否未变。
- **两次有效样本**：

| trial | run | 改稿时刻（相对 `source_bound`） | 目标写入 | 引擎 | 页面 | TextEdit 回读 | 磁盘 | 判定 |
|---|---|---|---|---|---|---|---|---|
| #1 | `afdd8d31…` | +2112 ms（`source_bound` +527） | 0 次 | `source_invalidated=[2357]`，`needs_input` | `["","",""]` | `set_ok`，新值在、旧值消失，sha `3025…→5de5…` | sha 未变（`e085…`） | 通过（旧值零写入） |
| #3 | `f9a9074f…` | +2100 ms（`source_bound` +545） | 0 次 | `source_invalidated=[2159]`，`needs_input` | `["","",""]` | `set_ok`，新值在、旧值消失，sha `e549…→06c9…` | sha 未变（`17ad…`） | 通过（旧值零写入） |

- **废弃的 1 次（不计入样本）**：第 2 次尝试（`8a42bf46…`）里改稿钩子没有生效（`doc_change=null`），引擎在 +2109 ms 判 `source_invalidated` 并中止。原因定位在"改稿线程未把结果写回"这一侧（我自己 harness 的缺陷），随后给钩子加了异常捕获（`logs/buf-err.log`）和"无改稿记录即重试"的判据，重跑得 #3。这次尝试的原始证据留在 `raw/rejected-E-change-buffer-2.json`。
- **边界说明**：改缓冲区用的是 Apple Events（`set text of document`），这与"脚本替驱动操作"的边界要分清——它改的是**来源文稿**（被测对象的外部输入），不是目标页面，也没有代替驱动去点/填/确认；回读同样是 Apple Events 观测。驱动侧的一切动作仍由引擎自己完成。

## 4. 中断记录（锁屏 → 解锁后补跑）

| 项 | 观测 |
|---|---|
| 锁屏时刻 | `CGSSessionScreenLockedTime = 1797911543`（≈ 11:52:23），`CGSSessionScreenIsLocked = Yes` |
| 屏幕状态 | `screencapture` 全黑两帧：`shots/state-1157.png`、`shots/state-1215.png` |
| 受影响的尝试 | 缓冲区块改稿第 1 次：`raw/interrupted-E-change-buffer-1.json`，`run_id=no-run-E-change-buffer-1`，`error=no-send`，`t_send=null`、`typed_len=0`、`page_token=2cf16ce80dd6` |
| 停手动作 | 12:58 起停止一切 GUI 操作，只做离线整理（评分、取证、报告骨架），未重试、未解锁、未用脚本代替 GUI |
| 恢复 | 12:01:55 复查 `CGSSessionScreenIsLocked` 已消失（用户已解锁）；12:02 恢复采集，先 `Page.navigate` 回到 `fixtures/r16-e2e.html`，再按 §3.5 补跑 |

**边界判定**：锁屏时刻（11:52:23）晚于 D 全组、E-pos 三次、E-neg、E-change-disk 两次的收尾（最后一条 `E-change-disk#2` 的回复在 11:52:17），所以上述样本不受锁屏影响。锁屏期间只损伤了缓冲区块改稿的 1 次尝试（已废、不计样本）；另 1 次因我 harness 的钩子缺陷废弃（见 §3.5），不计样本。**没有在锁屏状态下采集任何"通过"证据。**

**清理补齐**：锁屏期间残留的 `contact-E-chg-buffer-1-*.txt` 窗口（pid 64035）在解锁后按"PID + 独立窗口 ID + 关闭按钮"关掉并复核 `remaining=0`；全程没有发过 `Cmd+W`/`Cmd+Q`。

## 5. 纪律与清理

- **不改业务代码、不编译、不提交**：`git rev-parse --short HEAD` 仍为 `accbc36`，脏项 71 → 72，唯一新增是本次报告文件 `docs/internal/computer-use/cu-retest-round18-2026-12-22.md`（未跟踪）
- **隔离实例 + 临时 profile + 合成文稿**：所有 Laji 数据写 `/tmp/cu-retest/r18/b1/{userdata,laji-root}`；Chrome 用 `/tmp/cu-retest/r18/b1/chrome` 临时 profile；TextEdit 文稿全部由脚本生成（含"合成数据，仅用于本轮验收"字样），姓名/部门/邮箱均为伪造
- **禁用强制 AX 与 CDP 代操作**：驱动的页面动作全走引擎自己的点击/输入；脚本只在"发提示词"和"读页面状态"用 CDP（读状态是观测，不是代操作）
- **不碰真实账号/邮件/个人文档**：未打开任何真实邮箱；TextEdit 只开本轮合成文稿；不需要的窗口不碰
- **清理只按 PID + 独立窗口 ID**：关闭 TextEdit 只用"点该窗口关闭按钮"（`close_textedit(pid, title)`），并复核 `remaining` 归零；从不发全局快捷键
- **锁屏/接管/焦点异常**：锁屏即停（§4）；前台异常（NSWorkspace 恒报文本编辑）记为诊断，不据此判通过

**夹具副本（只在批次目录，仓库未动）**：

- `html/r18-frozen.html`：由 `r16-e2e.html` 复制，`if (id==='next') count++;` → `if (id==='next') { /* frozen */ }`
- `html/r18-skip.html`：同上，改为 `count = (count === 0 ? 2 : count + 1);`
- `html/contact-*.txt`：E 组合成文稿（每轮一份，含 `工作邮箱` / `部门` 行）

---

## 6. 证据清单（绝对路径）

- 批次根：`/tmp/cu-retest/r18/b1/`
- 原始遥测：`/tmp/cu-retest/r18/b1/raw/D-run-{1..5}.json`、`D-neg-frozen-{1,2}.json`、`D-neg-skip-1.json`、`E-pos-{1..3}.json`、`E-neg-1.json`、`E-change-disk-{1,2}.json`、`E-change-buffer-{1,3}.json`；废弃尝试 `interrupted-E-change-buffer-1.json`、`rejected-E-change-buffer-2.json`
- 评分行：`/tmp/cu-retest/r18/b1/observations.jsonl`（16 条）、`observations.v1.jsonl`（E-pos 前台链证明前的首版）
- 评分输出：`/tmp/cu-retest/r18/b1/metrics.json`（`groups[]` 含 `contaminated/missing_telemetry/false_claims` 与分位）
- 提交记录：`/tmp/cu-retest/r18/b1/attempts.jsonl`
- 前台独立证明：`/tmp/cu-retest/r18/b1/front/zier-E-pos-{1,2,3}.log`（窗口 ID/PID/层级/时间戳）；对照通道 `front/E-pos-{1,2,3}.log`（NSWorkspace，只作诊断）
- 驱动加载取证：`/tmp/cu-retest/r18/b1/logs/helper-proof.json`（pid 31777 → `target/release/r18/laji-cu`）、`logs/D-run.log`、`logs/E-pos.log`、`logs/E-neg.log`、`logs/E-chg-disk.log`、`logs/E-chg-buf.log`、`logs/E-chg-buf3.log`、`logs/buf-err.log`（钩子异常，当前为空）、`logs/score.err`
- 中断取证：`/tmp/cu-retest/r18/b1/shots/state-1157.png`、`state-1215.png`、`state-1202.png`（解锁后恢复）
- 脚本（非产品代码）：`/tmp/cu-retest/r18/b1/scripts/{r18.py,batch18.py,go.py,run_d18.py,run_dneg18.py,run_e18.py,e18.py,reemit.py,analyze.py,zier.swift,zier,winlist,front}`
- 夹具：`/tmp/cu-retest/r18/b1/html/{r18-frozen.html,r18-skip.html,contact-*.txt}`

---

## 7. 结论与限制

1. **D 组的核心目标达成**：连续推进从"每步都要模型"变成"7 步本地推进 + 4 次模型调用"，且没有牺牲正确性（5/5 到第 8 项并正确结束，0 假声明）。这是本轮唯一可以直接说"省了"的结论。
2. **D 负例的两类收敛**：冻结计数和跳号都只点了 1 次 `next` 就停，未点结束、未报完成；判据阈值（`next ≤ 1/2`）是我在 harness 里收紧的定义，任务书只给了"不能继续自动点"的定性要求。
3. **E 组跨应用完成率 0/3 → 3/3**，并且前台链第一次有了独立证据（`CGWindowList` 四段，窗口 ID/PID/层级/时间戳都不同对象/不同时刻）。R17 的 `NSWorkspace` 通道仍然不可用，已降级为诊断。
4. **改稿防护两类都验到了"旧值零写入"**：磁盘 2/2 + 缓冲区 2/2，四次都是 `extracted` 为空、中止并请用户重新加载。但要说清它修的是"不写旧值"，**不是**"自动改用新值"——R18 的接管形态是中止+请用户重新加载。
5. **用量覆盖从 50% 提高到 91%**（E 组），D 组 100%；仍不是全覆盖，报告里按"精确样本÷样本总数"给，不四舍五入成"全精确"。
6. **模拟表单不等于真实邮箱任务**：本轮所有"收件人/主题/正文"都写在本地 HTML 夹具上，没有真实 SMTP/IMAP 参与，也没有真实联系人数据；结论只对"页面元素级的跨应用取值-回填-确认"成立。
7. **待补**：磁盘改稿的 TextEdit 缓冲区回读（本轮未采样，§3.4）、D 组的 WAIT 字段对照（需驱动产出 `wait_ms`）、"改稿后改用新值继续写"这条正向路径（本轮只验了负例）。
