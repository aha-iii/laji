# Computer Use 真机复测 · 结论（2026-12-21 · v2，含 R10 修订）

## 首屏一：用户看到的卡顿来自哪一层

按 R10 可测数据分层（`laji-cu ff266f34`）：

1. **取帧层 = 最大头，可测**：`frame` **314–400 ms/次**，且本机**没有 24 FPS 流**（`capture:"screencapture_window"`，每次真起 `/usr/sbin/screencapture` 子进程）。截图→模型→动作的循环，光取帧就 0.3–0.4 s/步。
2. **动作层 = 中等，可测**：`click`(axpress) 5–8 ms（但**零效果比例高**）、`click`(cursor) 52–75 ms、`write type` 173–195 ms、`drag` = `duration_ms`+30 ms、`read` 9–13 ms。
3. **预算层 = 偶发但极长，可测**：未运行应用拉起 **72.5 s**（`timeout_ms=15000` 不生效）、旧版审批 **120 s**，两者期间对上层**完全静默**（无进度事件）。"卡住不动"最可能属于这一类。
4. **模型链路层 = 无法判断**：缺 key、无 `~/.config/laji/config.toml`、无 8799/11434 服务 → 不猜、不虚报（样本 0）。

## 首屏二：判定

**结论：有条件交付（R10 后收窄）。** 前台点击、应用拉起、Web 拖动、计算器长链、空正文备忘录粘贴可用；硬缺陷为：**(P0) 备忘录既有非空正文写入 0 落地（1 次真派发 + 1 次换 run 重派发，5 个时间梯度回读字数恒 48）**、**(P1) 设置侧栏离屏行零帧 detached 壳被误判 `stale_control [role]`**、**(P1，新) `app=<bundle>` 多实例解析到非前台老实例**、**(P1，新) `key` 通道在备忘录上 `ok:true` 却零变化（静默假成功）**。此外 AXPress 的 `verified` 档实测 0/2 不触发，四态实际退化为 `dispatched`/`failed` 两档。

> **两条 R10 更正**（旧报告口径有误，以本文为准）：
> 1. **R8「canvas 拖动 `up=0`」作废** —— 那是 `app=com.google.Chrome` 解析到后台老实例（pid 59244）打错靶；显式 `pid=64291` 后 5/5 事件全闭环、`up` 坐标=释放点（含 1 个跨元素负例）。
> 2. **R9「5 次独立写入实验」撤回** —— 实为 1 次真派发 + 4 次守卫拦截；且已排除"读回滞后"（200/500/1000/2000/4000 ms 五档字数恒 48），同 run 内 `read` 不能自愈守卫，必须换 run，换 run 后仍不落地。

> **门声明（重要）**：被测驱动 `laji-cu` md5 `ff266f34300949c104a1838785e54609`（1,745,896 B，12-21 12:08）在 R10 全部测量期间（13:09–13:16）保持一致，13:17:56 采样仍为同一 md5，故所有驱动侧数据可归因于该构建。但**收工门（13:19:28）已变为 `0c83f51a…`（1,764,280 B）**——并行进程在同一仓库改码并 `cargo build --release`（pid 65837/69195→69602），把驱动与引擎一起重建（引擎 `77aa3277…`→`c7d11334…`→`477d969a…`）。**被测构建已不在工作区，本轮按冻结规则不算"封闭样本"，也无法复跑对照。** R10 全程未调用引擎，数值不因引擎漂移而变化。HEAD `85d39e9`，未 commit/push。

## 逐项判定表

| 项 | 判定 | 硬证据指针（路径 / trace / 截图） | 样本 n/N | 可靠度 |
|---|---|---|---|---|
| ① 备忘录 空正文粘贴 | 通过 | `r8/logs/r8_notes_b.trace.json`（`notes_paste`/`verified=true`）；截图 `/tmp/cu-retest/shots/r8_notes_b_after.jpg` | 1/1 | 中：回读走标题/截图，AX 文本区未同步回显 |
| ① 备忘录 既有非空正文追加 | **失败（P0，未修好；R10 已纠正归因）** | `r10/logs/r10_notes_controlled.json`：S3 单次 `write type` 192.5 ms → `E_WRITE_UNCERTAIN/AX_PENDING`；S4 五档回读（200/500/1000/2000/4000 ms）字数**恒 48**、`tail_in_value=false`；S5 同 run `read` 31 ms ok 但 S6 再写 **0.5 ms 被守卫拦**；S7 换 run 重派 172.7 ms 仍 `AX_PENDING`；S8 终态 `chars=48`。计数：**派发 2 次、落地 0 次、守卫拦截 1 次** | 1 受控实验（1 写 + 5 回读）+ 换 run 复核 | 高：排除读回滞后与选区不可读两种假设 |
| ① 备忘录 通道判别（新） | **`key` 静默假成功（P1，新）** | `r10/logs/r10_notes_channel.json`：`key "a"` → `ok:true`、`via:"hid"`、43.6 ms，字数仍 48（**零变化**）；`type "Z"` → `AX_PENDING`、字数仍 48 | 1 通道 ×2 对照 | 中高：回包与界面直接矛盾 |
| ① 备忘录 纯文本分支 | 平台不支持 | Notes 无「制作纯文本」切换项；`helper.swift:331` `makeBlankDocumentPlain` 仅 TextEdit 可切换 | 0/— | 高：平台侧无入口 |
| ② 访达双击 → Preview | 通过（R8 单例） | `r8/logs/r8_finder.trace.json`；`at=[572.5,261]`，Preview pid 57895，标题 `doc.pdf – 页码：1/3`；**无截图**（本轮 shots 目录未产出该场景图，证据仅 trace 字段） | 1/1 | 中：R9 冷启动对照受环境受阻未完成 |
| ② 本地 canvas 拖动 | **通过（R10 重判，旧 `up=0` 作废）** | `r10/logs/r10_drag.json`：正确 pid 下 6 样本，画布内 **5/5** `pd/pu/md/mu` 逐次 +1 且 `up` 坐标=释放点；负例 d6 释放到画布外 → `pu` 停在 5、`pl=1`（pointerleave）、无 `pointerup` | 5 正 + 1 负 | 高：事件序列+坐标双证 |
| ③ 设置侧栏 离屏行 `stale_control [role]` | **根因已定位（缺陷，P1）** | `r9/logs/r9_stale_pair.json`（通用 3/3 ok / 键盘 3/3 stale）；`r9_stale_ab2.json`（滚入视口后 3/3 ok）；31 行 21 live / 10 dead；探针 `r9/axfind` | 6 对照 + 6 旁证 | 高：同路径、仅视口内外变量，两次独立一致 |
| ④ AXPress 结果态 | **四态实际只有两档（P2，R10 重判）** | `r10/logs/r10_axpress_chrome.txt`、`r10_axpress_toggle_retry.txt`：开关值真变（1→0→1）仍回 `verified:false/outcome:"dispatched"`（**verified 0/2 不触发**）；Chrome 两按钮 `dispatched` 零效果 2/2；空白 `click_at via=ax` 也 `ok/dispatched`；窗外坐标 `ax_press_failed`；`uncertain` 未构造 | 3 正 + 2 负 + 1 空白 + 3 重试 | 高：正负例同形已确认 |
| ④b AXPress 后换 cursor 是否自动重放 | **不自动重放（3/3）** | 同上：axpress（7.3/6.6/6.6 ms）零效果后，`via=cursor`（75.0/53.4/52.0 ms）每次只 +1（count 0→1→2→3） | 3 组 | 高：计数只 +1 |
| ⑤ Safari / Photos / Freeform 启动 | 启动通过（R8）/ 动作未打通 | `r8/logs/r8_apps.trace.json`：Safari `CU-快照-A页`；Photos 最近保存 1,012；Freeform 欢迎页 `继续` | 3 应用 | 中：Freeform 未新建看板；R9 冷启动受阻 |
| ⑥ 计算器长链 | **通过（R9 解除 R8 inconclusive）** | `r9/logs/r9_calc2.trace.json`：20 步，终值 **20,833**，全部 `changed=true`、无 `target_not_frontmost`；结果字段 row3 `StaticText "编辑字段"` | 20/20 | 高：逐键回读与预期算术一致 |
| ⑦ 中断与恢复（状态机） | **通过** | `r9/logs/r9_selftest_control.json`：`--self-test control` **80/80**，0 失败 | 80/80 | 高：状态机实跑；Esc 自派发 / 暂停触发见下 |
| ⑦ 双击 Esc 自派发 | 按设计不可自派发 | `helper.swift:2998-3014` 事件 tap；`LAJI_MAGIC` 合成事件被排除 | 0/— | 高：代码级证据，路径只能人工按键 |
| ⑦ 暂停 / 继续 E2E | 未覆盖 — 需人工触发 | 无 pause op；暂停仅控制条 `controlbar.swift:384/398` `set(.paused)` 或 panic | 0/— | 中：无 GUI 单实例无法自动触发 |
| ⑧ 驱动重启连接隔离 | **有风险（P1）** | `r9_restart.json`、`r9_restart_alias.json`、`r9_restart_alias2.trace.json`：新进程旧 `s1`+旧 `run_id` 被受理；`s1…sN` 跨实例重号 | 3 组 | 中高：存在性校验生效，id 唯一性未保证 |
| ⑨ UI 单实例 `focus launch=true` 自抬窗 | 部分通过（P2） | `r9/logs/r9_ui_single.json`：后台访达 ok 17.5 ms → pid 782；未运行 Freeform `E_APP_DENIED` 120,201 ms；单实例锁生效、stale lock 不自动清 | 1 正例 + 1 阻塞 | 中：已运行应用可自抬；未运行应用授权阻塞 |
| ⑩ 多实例 `app=<bundle>` 解析（R10 新） | **缺陷（P1）** | `r10/logs/r10_appres.trace.json`：`read app=com.google.Chrome` → pid **59244**（后台老实例，`active:false`，标题仍是旧页 `CU-DRAG down=0 up=0…`）；`pid=64291` 才正确。前 6 次 drag 全 `E_NOT_FRONTMOST`（0.3–0.6 ms） | 2 实例 / 12 次动作对照 | 高：`list_apps` 与标题回读互相印证 |
| ⑪ 未运行应用拉起预算（R10 新） | **`timeout_ms` 不生效（P2）** | `r10/logs/r10_approval_probe.json`：`focus launch=true, timeout_ms=15000` 实测 **72,512.7 ms** 才返回 `ok`；期间 `status` 22.5 ms 可答、`events=[]`（静默）；阻塞期 `SIGTERM` → 0.0 s 退出但调用方只得 `driver exited` | 2 次阻塞实测 | 高：单次即可判定超预算 |
| ⑫ 120 s 授权等待（代码级） | **旧版固定 120 s；工作区源码已改 ≤15 s 预算制（未编译）** | `git diff`（被删 `< 120.0`、旧 `approvalPrompt{key,name}`）；现源码 `helper.swift:1209/1445/1453`（`approvalSeconds(timeout_ms)` ≤15 s、`E_APPROVAL_TIMEOUT`）、`main.swift:402` 自测；`addingTimeInterval` 全量 7 处（仅 `3641` 吃 `timeout_ms`） | 7 处 / 3 文件 | 高：代码 + R9 实测 120,201 ms 互证 |
| ⑬ 驱动侧四项指标（R10 新） | **机制未激活 → 不可测** | `r10/logs/r10_perf.txt`、`r10_stream_probe.txt`、`r10_frame_keys.trace.json`：`capture:"screencapture_window"`、`frame_timing:{}`、`changed_cells:-1`、`detail:{}`；`frame` **314–400 ms**（n=5）；headless 与 UI 两种实例一致 | 4 项 / 0 有效样本 | 高：字段级证据 |
| ⑭ 模型链路六项（R10 新） | **不可测（缺 key/无 config/无服务）** | 无 `~/.config/laji/config.toml`；8799/11434 无监听；样本 0 | 6 项 / 0 样本 | 高：前置条件缺失明确 |

## R8 明细（独立口径，不并入 A/B 主口径）

完整明细见 `docs/internal/computer-use/cu-retest-round8-2026-12-21.md`。要点：

- **备忘录 ①**：空正文 `notes_paste` 落地、`verified=true`；既有 R7 笔记追加后缀 `E_WRITE_UNCERTAIN`、未落地。探针原始选区：R7 打开态 `CFRange(55,0)`，`numberOfCharacters=55`，非 nil、非 0/0，选区/value 均 settable。
- **遮挡 ②**：Finder 列表视图双击点 `[572.5,261]`，Preview pid 57895，标题 `doc.pdf – 页码：1/3`；canvas 拖动 3 次无遮挡报错。
- **stale ③**：键盘行快照 `[103] Button "键盘"`；点击时同句柄回读 role 不符被 `[role]` 拒（R9 已定位根因为离屏 detached 壳，见下）。
- **AXPress ④**：Chrome 按钮 AXPress 已派发但计数未变，印证「下发 ≠ 生效」。
- **应用 ⑤**：Safari/Photos 启动见窗口；Freeform 停在欢迎门。
- **计算器 ⑥**：17 步链，1 次前台被占拒；结果回读不可核实（R9 已重测解除）。

## R9 明细（补量 / 反向回归 / 中断恢复 / UI 单实例）

完整明细见 `docs/internal/computer-use/cu-retest-round9-2026-12-21.md`。要点：

- **备忘录 ②d ×5**：非空既有正文追加 5/5 未落地；首次 `E_WRITE_UNCERTAIN`（`AX_PENDING`，兜底也失败），后 4 次被「上次输入未核实」守卫连锁拦截。探针回读字数 48 不变，无后缀。②a 选区探针 ×3：`CFRange(0,0)`、location 0、count 55、valen 54。
- **stale 根因**：离屏行在 AX 层退化为零帧、无父的 detached AXButton 壳（`AXFrame=[0,1080,0,0]`、`kAXParent=nil`），read 误当可点行输出；点击 `label(element)` 读不到 role → role 不符 → `stale_control [role]`。对照实验：视口内通用 3/3 ok，离屏键盘 3/3 stale；滚入视口后同一行同一 index 3/3 ok。31 行 21 live / 10 dead。
- **计算器 20 步**：`1,234+5,678=6,912` → `×3=20,736` → `+99−2=20,833`；20/20 `changed=true`，无前台被占。结果元素 = row3 `StaticText "编辑字段"`。
- **AXPress**：负例 Chrome 按钮 0→0（axpress 已派发、DOM 未激活）；正例计算器数字键 `20,833→7`（派发后真变）。第三例为已选中态对照，不计通过/失败。
- **中断恢复**：状态机 `--self-test control` 80/80 通过；双击 Esc 驱动不可自派发（合成事件被排除），只能人工；暂停无 op 入口，需控制条 / 人工触发。重启隔离：新进程旧快照旧 run_id 被受理，跨实例 snapshot id 重号为设计风险。
- **反向回归（受阻）**：Finder 双击未导航到夹具目录、canvas 拖动 `E_NOT_FRONTMOST`、Safari/Photos 冷启动后驱动未在运行进程内找到——均为本轮会话启动/抬前环境受阻，R8 已验证路径结论维持不变。
- **未打通项**：Freeform 新建看板加形状/文本、Photos 切下一张/缩放回读。

## R10 明细（用户逐条质疑后的重判轮）

完整明细见 `docs/internal/computer-use/cu-retest-round10-2026-12-21.md`。要点：

- **备忘录（P0 归因纠正）**：一次受控实验取代"5 次独立写入"说法。单次 `write type` 192.5 ms 后，200/500/1000/2000/4000 ms 五档回读字数**恒 48**、无后缀 → **不是读回滞后**；同 run 内 `read`（31 ms，ok）**不能自愈守卫**，再写 0.5 ms 被拦 → **必须换 run**；换 run 后允许派发（172.7 ms）但**仍 `AX_PENDING` 不落地**。计数：派发 2 / 落地 0 / 守卫拦截 1。
- **`key` 通道假成功（新 P1）**：`key "a"` 在备忘录返回 `ok:true, via:"hid"`（43.6 ms），界面零变化；对比 `type` 至少会报 `AX_PENDING`。发送/删除类动作走 `key` 会拿到假成功。
- **canvas 拖动（旧判定推翻）**：夹具 `r10/html/drag.html` 记录 `pd/pm/pu/pc/pl/md/mu` 与 down/up 坐标。正确 pid 下 6 样本：画布内 **5/5** 齐全且 `up`=释放点（d1 释放 (622,537.7)→页面 `up=600x399`）；负例 d6 释放到画布外 → `pu` 不增、`pl=1`、无 `pointerup`。**R8 的 `up=0` 是打错实例**，不是驱动不派发释放。
- **多实例解析（新 P1）**：`app=com.google.Chrome` 落到后台老实例 59244（旧页标题），显式 `pid=64291` 才正确；前 6 次 drag 全 `E_NOT_FRONTMOST` 即由此而来。
- **120 s 预算（代码级）**：HEAD 里确为固定 120 s；**当前工作区已被并行改成 `approvalSeconds(timeout_ms)` ≤15 s + `E_APPROVAL_TIMEOUT`（未编译，不在被测二进制内）**。`addingTimeInterval` 全量 7 处，只有 `helper.swift:3641`（`wait_change`）真正消费 `timeout_ms`；`focus launch=true` 的 launch 等待仍不吃预算（实测 72.5 s）。
- **AXPress 四态**：`verified` 实测 0/2 不触发（开关值真变仍报 `dispatched`），`dispatched` 同时覆盖"真生效/零效果/按空白"，`uncertain` 仅以 `E_WRITE_UNCERTAIN` 存在且本轮未构造。**未核实后换 `via=cursor` 不自动重放（3/3 只 +1）。**
- **性能口径**：`6.85 ms` 重新标注为**驱动调用耗时**（不含 220 ms 脚本等待、不含模型）。本轮 A 口径：`read` 9–13 ms、`click`(axpress) 5–8 ms、`click`(cursor) 52–75 ms、`type` 173–195 ms、`drag` = `duration_ms`+30 ms、**`frame` 314–400 ms**；C 口径（端到端含模型）不可测。
- **驱动侧四项**：24 FPS / 变化帧通知 / 静态复用 / 局部高清**全部机制未激活**（无 SCK 流 → `screencapture_window` 回退），非样本不足；字段证据 `capture/frame_timing/changed_cells/detail`。
- **模型链路六项**：样本 0；已写明"要拿到数字最少需要什么"（config.toml 的 `[[model.profiles]]`+`[model.routing]`、`laji daemon start`、`laji run "<任务>"`，或本地 11434）。

## 双口径统计

### 口径 A（诊断子集，R6/R7 主轮次）

- **A：114/118 = 96.6%**（分子 114 ok，分母 118 可定位动作）。

### 口径 B（全量非 `status`，聚合 `logs/*.trace.json`）

- **B：154/160 = 96.2%**（分子 154 ok，分母 160 非 status 动作）。
- 多出的 2 条失败：`r6_dismiss` #2 `click`（AXError -25205）、`r6_probe` #8 `read`（`target_window_not_found`）。

### R8 / R9（独立，不并入主口径）

- **R8**：写入/点击类动作约 27 条，ok 22；环境受阻 1（计算器 `target_not_frontmost`），其余为失败/非动作。
- **R9**：有效动作 31 条——计算器点击 20/20 ok；AXPress 有效 2（1 负例未变、1 正例真变，另 1 已选中态对照不计）；备忘录追加 5/5 未落地；中断状态机 80/80；重启隔离 3 组；UI 自抬窗 1 正例 + 1 阻塞；回归受阻 4（Finder 未定位、canvas `E_NOT_FRONTMOST`、Safari/Photos 未找到进程）。
- **环境受阻样本单列**：`E_APP_DENIED`、`target_not_frontmost`、`E_NOT_FRONTMOST`、前台守卫、启动时延、遮挡拒绝、冷启动未就绪类样本不计通过也不计失败；R9 受阻 4 条不并入 R9 成功/失败分母。

### R10（独立，且按冻结规则不算封闭样本——驱动与引擎均被并行重建）

- **R10 有效动作 34 条**：备忘录受控实验 8 步（派发 2、落地 0、守卫拦 1、回读 5）；通道判别 3（`key` 假成功 1、`type` 未落地 1、TextEdit 未找到 1）；拖动 6（5 正 1 负）；AXPress 11（3 正 / 2 负 / 1 空白 / 3 重试 / 1 窗外失败 / 1 开关回滚）；多实例对照 2；预算实测 2。
- **R10 成功率不并入 A/B**：主口径维持 **A 114/118 = 96.6%**、**B 154/160 = 96.2%**。R10 属"判定纠正"轮，混入成功率会掩盖真实缺陷分布。
- **R10 环境/机制受阻单列（不计成败）**：120 s 审批未复现（授权表全 `always`）；`uncertain` 态未构造；24 FPS / 通知 / 复用 / 局部高清四项机制未激活；模型链路 6 项缺前置；TextEdit 对照未取得。

> R8/R9 为不同场景、不同时段的解锁补测，样本与主口径 A/B 分开统计；主口径维持 A 114/118、B 154/160。R10 只做重判与新增取证，不重算成功率。

## 未覆盖清单（按原因分类）

**平台不支持（平台侧无入口，非未通过）**
- 备忘录纯文本分支：Notes 无纯文本切换项；`helper.swift:331` `makeBlankDocumentPlain` 仅 TextEdit 支持。

**按设计不可自派发（代码级约束，非「没跑」）**
- 双击 Esc 判停：事件 tap 排除 `LAJI_MAGIC` 合成事件（`helper.swift:2998-3014`），驱动无法自派发双击 Esc，只能人工按键；自动化覆盖范围限状态机与 `task stop` / 控制条路径。

**需人工触发 / 授权（环境或入口限制）**
- 暂停 / 继续 E2E：无 pause op，暂停仅来自控制条（`controlbar.swift:384/398` `DesktopControl.set(.paused)`）或 panic；无 GUI 单实例时无法自动触发，E2E 仅有状态机证据。
- 未运行应用启动：`focus launch=true` 对未运行 Freeform 返回 `E_APP_DENIED`（授权被拒，120,201 ms，超时被拉长到 120 s）；未运行应用的启动 / 授权路径待打通。
- Freeform 真实动作：新建看板 → 加形状/文本 → 回读确认，动作路径未打通。
- Photos 真实动作：打开一张图 → 切下一张或缩放 → 回读确认；冷启动即受阻。
- 访达 / canvas / Safari / Photos 冷启动干净对照：本轮会话启动 / 抬前受阻，未取得。

**其他本轮未覆盖（R10 追加，均不计成败）**
- **120 s 审批路径未复现**：`~/.laji/cu.json` 的 `approvals` 已把 14 个 app 全部标为 `always`，日志为 `resolved=allow`，审批被直接放行；未为凑数字改用户授权配置。旧版"固定 120 s"以 R9 实测 120,201 ms + 代码 diff 互证。
- **`uncertain` 态未构造**：需 `AXPress` 返回 `.cannotComplete`（目标 AX 服务无响应），无可安全制造的场景。
- **24 FPS / 变化帧通知 / 静态复用 / 局部高清**：机制未激活（无 SCK 流，`capture:"screencapture_window"`、`frame_timing:{}`），非样本不足。
- **模型链路六项**：本机无 `~/.config/laji/config.toml`、无 8799/11434 服务，样本 0；"最少需要什么"见 R10 明细 §8。
- **多实例歧义分支**：只覆盖 Chrome 一例（2 实例、1 前台 1 后台），"两个实例都活跃"的判定分支未测。
- **TextEdit 通道对照**：`target_not_found`（当时未运行），未取得。

## 修复优先级（按性价比排序）

| 优先级 | 问题 | 代码位置建议 | 预期收益 |
|---|---|---|---|
| **P0** | 备忘录既有非空正文写入 0 落地（R10：派发 2 次、落地 0 次、守卫拦 1 次；5 档回读字数恒 48，已排除读回滞后） | `helper.swift:1733-1742`（Notes 路由）+ `interaction.swift:384-401`（`editorInsertion`/`editorTarget`，`:393`）；先核实既有正文选区与插入点，再做回读比对；同时把"守卫"与"写入失败"分开计数，避免把 1 次派发说成 N 次 | 打通非空备忘录写入；交付前最硬阻塞 |
| **P1** | `app=<bundle>` 多实例解析落到后台老实例（R10 新，直接导致 R8 `up=0` 误判） | `helper.swift:1262` `auditPid`/`findApp`：多实例时优先 `isActive`/`isFrontmost`（或返回歧义错误要求显式 `pid`），read 回包带上实际命中的 pid + instance 标识 | 消除"打错实例"类假失败；让 read 的标题回读不可能指到别的窗口 |
| **P1** | `key` 通道在备忘录上 `ok:true` 但零变化（R10 新，静默假成功） | `helper.swift:1758-1786` 之外的 `key`/`hotkey` 分支：派发后加一次轻量回读（字数/选区/`AXValue` 摘要），无法核实就回 `verified:false` 或 `E_WRITE_UNCERTAIN`，禁止无条件 `ok` | 消除"回包成功、界面没动"的最危险假成功（发送/删除类动作尤其） |
| **P1** | read 输出收录离屏零帧 detached 行，误判 `stale_control [role]` | read 采集 `Snapshot.elements` 填充（`helper.swift:900-930`）：标注 / 滤掉零帧、无父、AXUnknown 的行（`offscreen=true` 或不收录）；判定分支 `helper.swift:1040` `validateObservedControl`、`helper.swift:1050-1054` `freshButton` 兜底区分「元素已死 / 未实例化」与「role 真漂移」，前者报新 `E_OFFSCREEN`（提示滚动 / 自动滚入视口），后者才 `stale_control [role]` | 消除侧栏离屏行误拒，原生列表点击更稳 |
| **P1** | 无 SCK 流时静默退化到 `screencapture` 子进程（314–400 ms/帧），24 FPS / 变化通知 / 静态复用 / 局部高清四项机制全部失效（R10 新） | `helper.swift:2430` `Preview.attach(…, captureRun:)` 与非空 `run` 的绑定；退化为 `screencapture_window` 时应在回包里显式带上 `capture_fallback:true` 与原因，别让上层以为有流 | 直接决定"每步 0.3–0.4 s"的取帧成本能否消掉 |
| **P1** | snapshot id 跨实例重号，旧 id 语义指到新快照 | `helper.swift:140-145` `snapshotSeq` 进程内计数器：id 加进程随机前缀 / 启动时间戳；resolve 阶段在 `validateObservedControl` 前补 pid / 实例归属校验 | 消除重启后旧 id 错指新快照的歧义 |
| **P2** | AXPress 四态实际只有两档：`verified` 实测 0/2 不触发，`dispatched` 同时覆盖"真生效/零效果/按空白" | `helper.swift:1928-1945`：开关类改小延时轮询比对（60–120 ms 内最多 2 次）；非开关类明确回 `needs_readback:true`；`click_at via=ax` 命中 WebArea 这类"无控件"情形应直接判失败 | 让"点没点上"可判，减少模型盲目重试 |
| **P2** | 拉起/审批预算不统一：`focus launch=true` 实测 72.5 s、旧版审批固定 120 s，期间对上层静默 | 工作区源码已改 `approvalSeconds(timeout_ms)`≤15 s + `E_APPROVAL_TIMEOUT`（`helper.swift:1209/1445/1453`），但 `focus launch=true`（`helper.swift:1485-1515`）仍不吃预算；统一传同一 `deadline`，并在等待期 emit `approval_pending`/`launch_pending` 事件 | 消除"卡住不动且无反馈"；这是用户主观卡顿的第二大来源 |
| **P3** | 计算器 / 长链结果回读依赖正确元素定位 | `helper.swift:317-329`（结果字段读取）；R9 已确认结果字段为 row3 `StaticText "编辑字段"`，固化该定位 | 长链可逐键核对，支撑复杂计算场景 |

## 遗留物（本轮自建，收尾未删）

- 备忘录 R8-B 测试笔记：标题 `R8-B 手动点击正文 Hello 🙂 《尾标 R8-B-END》 R8-SUFFIX-001`（非空，正文未被 R9 追加成功）。
- 夹具目录：`/tmp/cu-retest/r8/html/`、`/tmp/cu-retest/html/`（a.html、canvas.html、fixture.png）；探针 `axprobe` / `axfind` 与轨迹 `r8/`、`r9/`。
- 未动的既有夹具：R7 粘贴复测笔记、「剪贴板通道验证」、「链式结果：365×2 = 730」、「Computer Use 验收清单」；老测试 Chrome pid 59244（**本轮未杀、未动**，它的存在即"多实例解析"缺陷的证据）。
- R10 自建：`/tmp/cu-retest/r10/`（`logs/`、`html/drag.html`、`html/click.html`、`shots/r10_approval_sheet_probe.jpg`）+ 脚本 `approval_probe.py`、`notes_controlled.py`、`notes_channel.py`、`drag_loop.py` + 专用 Chrome 实例 **pid 64291**（`--user-data-dir=/tmp/cu-chrome-r10`，与老实例隔离）。
- 收工前前台：**Freeform（无边记）**——R10 `focus launch=true` 冷启动拉起，未关闭（避免干扰并行进行的其它工作）。系统设置「外观」页 CheckBox 已回滚原值 1。

## 交付物路径

- R8 明细：`/Users/lucongming/workspace/aha/laji/docs/internal/computer-use/cu-retest-round8-2026-12-21.md`
- R9 明细：`/Users/lucongming/workspace/aha/laji/docs/internal/computer-use/cu-retest-round9-2026-12-21.md`
- R10 明细（逐条重判 + 证据指针，本次新增）：`/Users/lucongming/workspace/aha/laji/docs/internal/computer-use/cu-retest-round10-2026-12-21.md`
- 本结论（v2，含 R10 修订）：`/Users/lucongming/workspace/aha/laji/docs/internal/computer-use/cu-conclusion-2026-12-21.md`
- R8/R9/R10 证据：`/tmp/cu-retest/r8/`、`/tmp/cu-retest/r9/`、`/tmp/cu-retest/r10/`（`logs/` 轨迹、`shots/` 截图、`html/` 夹具、`axprobe`/`axfind` 探针）
- 指针写法约定：表中 `r8/logs/…`、`r9/logs/…`、`r10/logs/…` 均相对 `/tmp/cu-retest/` 解析；截图实际落盘在 `/tmp/cu-retest/shots/`（`r8_lock.jpg`、`r8_notes_b_after.jpg`、`r8_notes_d_after.jpg`、`r8_preview_pv.jpg`）与 `/tmp/cu-retest/r10/shots/r10_approval_sheet_probe.jpg`。R9 全程 headless 未截图，证据为 trace + AX 探针 JSON；R10 拖动/点击证据为窗口标题回读 + trace。

---

# R11 更正 / 新增（2026-12-21 · 持续视觉感知专项）

> 本节**就地追加**，不改上面 R8/R9/R10 的正文。R11 只测不改码，全程跑冻结副本 `laji-cu` md5 **`0c83f51a78c05c1eeed481863e5b73cc`**（`/tmp/cu-retest/r11/frozen/`）。实验期间仓库 `target/release/laji-cu` 已被并行进程清空且未重建，故本轮不存在"被测体被换"。明细见 `cu-retest-round11-stream-2026-12-21.md`。

## 一、对 R10 结论的两条更正

> **归因前提（先说清楚，避免把构建差异算成测量差异）**：R10 测的是 `laji-cu` md5 `ff266f34…`，R11 测的是 `0c83f51a…`（13:16 由并行进程重建的另一版）。两个构建不同，因此下面两条是**"在 `0c83f51a` 上成立"的更正**，不能反推 `ff266f34` 的代码状态；`ff266f34` 已不存在，无法对照复跑。

1. **「本机没有 24 FPS 流」→ 在 `0c83f51a` 上更正为「有流，但必须带 `run_id`」。**
   R11 A 组 8 形态 ×30 s：无 `run_id` 时 `capture` 恒为 `screencapture_window`（A1：13/13）、`frame_timing` 缺失；带 `run_id` 后 2–3 帧内转为 `stream` 并稳定（A2/A4/A5/A8）。B 组四类页面 30 s 实测 **22.97–23.22 fps**（seq 差分，重复率 0）。→ 在当前构建里，"没有流"的充分条件是"调用没带 `run_id`"（`helper.swift:3375-3402` `scoped` 守卫）。
2. **「取帧 314–400 ms/次」→ 在 `0c83f51a` 上更正为「冷启动/未建流时的单次成本，不是稳态」。**
   R11 冷启动首帧 342.4–414 ms（走 `screencapture` 子进程），与 R10 数值同量级；**热帧只要 4.2–6.0 ms（P50）/ 9.3–9.5 ms（P95）**，UI 形态 12.6/16.4 ms。首个 stream 帧出现在 cold 之后 **858–887 ms**。→ 当前构建下"每步 0.3–0.4 s"只会发生在流建立之前；建流后同一动作成本降 30–80 倍。R10 当时每次都是 314–400 ms 的具体原因（是没给 `run_id`、还是 `ff266f34` 无此路径）**无法再判定**，只能记"未定"。

## 二、R11 新增结论（真机）

| 能力 | 判定 | 关键数字 | 证据 |
|---|---|---|---|
| 持续采集（SCK 流） | **通过** | 23 fps 稳态；`screencapture` 子进程计数 0（60 s×6 状态） | `r11/metrics/{a_matrix,b_fps_*,f_resources}.json` |
| 24 FPS 达标率 | **通过（96%）** | 22.97 / 22.99 / 23.20 / 23.22 fps（static/num100/raf60/anim） | `r11/metrics/b_fps_*.json` |
| 真实热帧 | **通过** | P50 4.2–6.0 ms，P95 9.3–9.5 ms；UI 形态 12.6 / 16.4 ms | `r11/metrics/b_hot.json` |
| 变化帧主动通知 | **贯通，但粒度粗** | 布防 130/130；命中 70/130；延迟 P50 **50 ms** / P95 **63 ms**；重复事件 0；静态页误报 0/10 | `r11/metrics/c3_notify.json` |
| 小面积变化 | **失败（P0）** | p5(≈0.25% 面积)/p1/单字符/30 px 转圈/3×24 光标 **全 0/10**；36×36 按钮 `changed_cells=-1` | 同上 + `r11/metrics/e_regions.json` |
| `wait_change` | **通过** | 点击→返回 P50 18–54 ms（0 ms 场景）、218 ms（300 ms）、726 ms（800 ms）；无变化 0/5 误报，走满 `timeout_ms` | `r11/metrics/d_wait.json` |
| 增量视觉（`detail`+全局降采样） | **通过** | 9/9 九宫格返回 `detail`；全局图 1600→**768**，字节 -63%；IoU 0.279–0.42 | `r11/metrics/e_regions.json`、`r11/shots/E_*_evidence.jpg` |
| `region_target` 优先级 | **未验证** | 小目标无 box，传了也不改变结果（与 `ad_only` 完全相同） | 同上 |
| 窗口隔离与自动重建 | **通过** | 移动/缩放/最小化后 **4–23 ms** 恢复为 `stream`；不串别的应用画面；换窗口/关窗重建 ~1 s | `r11/metrics/g_anomaly.json` |
| `finish` 语义 | **需改口径** | `finish` 后 CPU 35%→0.07%（停采），但同 run 再取帧仍得 `stream`，RSS 361 MB 不回落 | `r11/metrics/{f_resources,g_anomaly}.json` |
| Runtime 全链路 | **模拟验证通过 / 端到端未取证** | 131 passed / 0 failed；`session_observer` 为 `pub(crate)`，Runtime→mock 未跑通 | `r11/metrics/h-report.md` |
| headless 能否建流 | **实测能，源码推断说不能** | A2/A8/B/F 的 headless 组均 `capture=stream`（23 fps） | `r11/metrics/{a_matrix,b_fps_static,f_resources}.json`；源码 `main.swift:589` |

## 三、R11 新增修复优先级（与上面 P0–P3 并列，编号续用）

| 优先级 | 问题 | 代码位置建议 | 预期收益 |
|---|---|---|---|
| **P0（R11 新）** | 变化检测阈值按"整窗 64×40 采样 + 80 个 8×4 tile、≥10 点差 >24"判定，**小于约 150×80 px 的局部变化一律看不见**（点按钮回显、输入框字符、转圈、光标全静默） | `helper.swift:2350-2362` `desktopFrameChanged`、`chrome.swift:248-262` `pageSample`/`pageChanged`：增加"小面积高对比"分支（单 tile ≥4 点差 >60 即触发），并让 `observe_changes` 回包带 `box` | 让"点完立刻知道有没有反应"成立；这是与 Skydive 级体验最实质的差距 |
| **P0（R11 新）** | `arm` 的基线会被导航/重绘污染：baseline 与当帧不同即 0 ms 误报（首版夹具 3/3 假命中） | `helper.swift:3251-3259` `WindowFrameStream.arm`、`3638-3650` `armChanges`：引入 `baselineAt`，只让 `capturedAt > baselineAt` 的帧参与 `consume` | 变化通知可信；避免上层把"页面刚加载完"当成"页面变了" |
| **P1（R11 新）** | 窗口标题变化会让增量视觉整体失效（`delta` 准入要求 `old.title == winTitle`） | `helper.swift:2545-2547`：准入条件改为 `window + bounds` 相同，标题降级为提示字段 | SPA/标题常变的页面也能拿到 `changed_cells` 与 `detail` |
| **P1（R11 新）** | `region_target` 只在"已有 box"内加权，小目标没有 box 就完全无效 | `helper.swift:2549-2552` `RegionGrid.delta(target:)`：允许 target 点周围固定窗口（如 96×96 px）作为兜底框直接 `detailCrop` | 模型说"看这个按钮"时真的能看到 |
| **P1（R11 新）** | 冷启动到首帧流 858–887 ms；首帧还要先付 342–414 ms `screencapture`；换窗重建 ~1 s | `helper.swift:3552-3592` `startCaptureIfNeeded`、`2460-2470` 兜底分支：预缓存 `SCShareableContent`、首帧异步返回上一帧而非同步 `screencapture` | 首帧延迟从 ~0.4 s 降到 ~50 ms 量级 |
| **P2（R11 新）** | 流式运行 60 s RSS 141→333 MB，`finish` 后 361 MB 驻留不回落 | `helper.swift:3951-3957` `stop()`：帧缓冲池归零；`4391-4395` `finish` 内显式 `stop()` + 清 `publishedCapture` | 长跑不涨内存；"结束"语义与资源回收一致 |
| **P3（R11 新）** | 无法从 `frame_timing.seq` 判断"是否换了流"（`finish`/`frame` 交替 10 次 seq 连续递增） | `publishCapture` 增加 `stream_epoch` 并随 `frame_timing` 下发 | 上层可判"流是否重建"，避免误用旧 seq |

## 四、R11 遗留物（本轮自建，未删）

- 冻结三件套：`/tmp/cu-retest/r11/frozen/{laji-cu,laji,liblaji_host.dylib}`（**唯一可信被测体**，原路径 `target/release/laji-cu` 目前不存在）。
- 夹具：`/tmp/cu-retest/r11/html/{notify,wait,grid,perf}.html`（`notify_v2_backup.html` 为修正前版本，保留作对照）。
- 专用 Chrome：`pid 73081`（`--user-data-dir=/tmp/cu-chrome-r11`），窗口 `wid 94986`；**未触碰**用户默认 profile、老测试 Chrome `59244`、其他 Agent 的进程与笔记。
- 数据与截图：`/tmp/cu-retest/r11/{metrics,logs,shots,scripts,h}/`。
- 收工前已确认：无残留 `c_notify`/`d_wait`/`e_regions`/`f_resources`/`g_anomaly` 进程；`~/.laji/cu-ui.lock` 不存在；前台为 Google Chrome（测试实例）。

---

# R12 快测（2026-12-21 · 5 分钟时间盒 · `laji-cu c2511048`）

> 被测：`laji-cu` md5 **`c2511048e0856207d513e54b339728fb`**（1,807,016 B，14:53），跑的是冻结副本 `/tmp/cu-retest/r12/frozen/laji-cu`。本轮只做"最能判 P0 的一小块"，明细见 `cu-retest-round12-quick-2026-12-21.md`。

| # | 结论 | 数字 | 证据 |
|---|---|---|---|
| 1 | **小面积变化漏报在本构建上不复现** | 36×36 按钮 **6/6**、单字符 **6/6**、静态负例 **0/6**（R11 同口径 0/10、0/10、0/10） | `r12/metrics/quick.json` |
| 2 | **但 box 精度塌了（新 P1）** | 按钮预测框面积占 5.2%、真实 0.114%，放大 45 倍；IoU **0.022**（typing **0.002**） | `r12/shots/px_btn_{a,b}.png`、`quick.json B.btn.post_frame` |
| 3 | **`region_target` 首次验证通过** | 同画面同 `changed_cells`(2313)：不传 → box 在广告区 `[500,219,1000,781]`；传 `[95,271]` → box 切到按钮区 `[0,156,208,407]` | `quick.json D.*` |
| 4 | **R11 的"基线被导航污染（3/3、0 ms 假命中）"本轮未复现** | 导航后 0.10 s 布防 **0/3** 假命中；1.30 s 布防 **0/3** | `quick.json C.*`（n 小，且夹具已改为"单次变更、无标题变化"，**记"未复现"，不记"已修"**） |
| 5 | **取帧性能与 R11 一致** | 热帧 24 次 P50 **5.65** / P95 **8.00 ms**；10 s seq 差分 **23.12 fps**；全程 `capture:"stream"` | `quick.json A.*` |

**新增修复优先级（P1，续前编号）**：`detail.box` 只是 tile 级并集，对 36 px 目标放大 45 倍 → 建议 `RegionGrid.delta` 产出 box 后、`detailCrop` 之前，用原始灰度在 box 内做一次细粒度收缩（`helper.swift:2297-2345`）。

**本轮未测（时间盒，明确不做结论）**：每类 ≥30 次统计、G 组异常恢复与 10 分钟稳态/内存曲线、E 组 Runtime↔模拟模型、F 组 `desktop_image_wire`、H 组六类交互端到端、`screencapture` 回落/headless 建流/`finish` 惰性/RSS 的 R11 回归项、真机无 Key 端到端时延。

---

# R12 全量（2026-12-21 · A–H 八组 · `laji-cu c2511048` · 同源冻结副本）

> 主报告：`docs/internal/computer-use/cu-retest-round12-2026-12-21.md`（383 行，含首屏 12 问、R11↔R12 对比、13 行评分表、六类结论、P0/P1/P2 清单）。原始数据 `/tmp/cu-retest/r12/{metrics,logs,shots,wire}/`。全程未改源码、未 commit/push、未重编译驱动。

| # | 结论（一句话） | 关键数字 | 证据 |
|---|---|---|---|
| 1 | **采集与热帧达标，长跑内存已不再泄漏** | 热帧 200/200，P50 4.67 / P95 9.00 ms；动态页 **22.94 fps**；G 组 50 分钟 1437/1437 帧全 `stream`，RSS 85.8→144.8 MB 后转平，finish 后 60 s 零增长（R11 是 141→333 MB、361 MB 驻留） | `metrics/A/a_group.json`、`metrics/G/g_group.json` §2 §8 |
| 2 | **变化检测明显变好但仍不完整；布防时序 P0 未修** | 正例 **510/570 = 89.5%**（CI 86.6–91.8%），单字符 `0/10→30/30`，静态误报 0/30；但 2×20 px 光标、8×8 红点 **0/30**；导航后立即布防仍有 **14/30** 令牌被渲染差异提前吃掉，布防后 2 s 才变 **22/30** 早事件（R11 的 P0「基线污染」未修，只是形态从"0 ms 假命中"变成"真变化漏报"） | `metrics/B/b_group.json`、`metrics/C/c_group.json` §3 §4 |
| 3 | **"有没有变"对、"变在哪"仍不行；多窗口直接退化** | 36 px 按钮 box 面积 6.5% vs 真实 0.12%，放大 **54.3×**、IoU **0.018**；同进程双窗口 **30/30 退化 `screencapture_window`**，P50 **454.5 ms/帧**（热帧的 40 倍）；`region_target` 单候选下不改变 box | `metrics/D/d_group.json`（407 张证据图）、`metrics/G/g_group.json` §6 §8 |
| 4 | **真机交互只过了一半，且暴露两个新 P1** | h1/h4/h6 5/5（DOM 计数 15/15、mclick 10/10、clicks 5/5），虚假完成 0；**h2 三章 500 字 0/5 落地**（首次 `type` 被 `E_REOBSERVE` 误拦，报错里"当前前台"就是目标应用自身）、**h3 草稿三字段 0/5 落地**（`E_WRITE_UNCERTAIN` 闩锁），`sent=false` 5/5；Chrome 不启动 `--force-renderer-accessibility` 时 `read` 网页元素为 0，按名点击必失败 | `metrics/H/h_group.json`、`h_group_noax.json` §9 |

**R12 得分（10 分制，13 项）**：持续采集 9 ／ 变化检测 7 ／ 事件驱动 5 ／ 局部视觉 3 ／ 多帧历史 — ／ 推理并行 6 ／ 非流式 — ／ 首动作延迟 7 ／ 连续操作 7 ／ 中断接管 3 ／ 窗口恢复 5 ／ 内存 8 ／ 结果核验 4。

**仍未验证（不得当作通过）**：真机端到端（无真实模型 Key、无独占窗口）、Runtime→本机 mock 跨层会话、模型请求装配层（`session_observer` 为 `pub(crate)`，5 个场景 0 取证）、多帧历史、非流式真实模型停顿、`region_target` 多候选、预览展开/收起（无协议入口 0/30）、暂停侧、停止/接管（E7/E8 无夹具）、Retina dpr=2、遮挡/关闭窗口。

**新登记问题**：P0-1 布防基线不重置（`helper.swift:2601-2620`、`armChanges 3251-3259`）；P0-2 极小目标漏报（`desktopFrameChanged 2350-2362`，与 `changed_cells` 口径分裂）；P0-3 `finish` 后布防静默失效（`4502-4508`，臂帧 30/30 是 `screencapture`、`observation=0`）；P1-1 小目标 box 放大 54×（`RegionGrid.delta 2297-2333`）；P1-2 多窗口无法建流（`attach 3487-3500`）；P1-3 激活后首写 `E_REOBSERVE` 误拦；P1-4 `E_WRITE_UNCERTAIN` 闩锁只能靠 `read full=true` 解锁；P1-5 E7/E8 无夹具、接管状态不置位；P1-6 装配层不可注入 + 历史图 48 KiB 边界无测试。
