# laji computer_use 真机复测报告（2026-12-20 · 新构建）

> 规范：`docs/internal/computer-use/cu-retest-2026-12-20.md`（顺序：准备 → 高风险五项 → 原十项 → 结果口径）
> 基线对比：`docs/internal/computer-use/cu-acceptance-2026-12-20.md`（上一轮 10:32 旧构建）
> 本轮只测不改代码。所有结论以**实际界面结果**（AX 回读、剪贴板回读、截图、文件系统）为准，不以工具返回 `ok` 为准。

---

## 0. 一句话结论

新构建把上一轮三个 P0 中的两个**实质修掉了**（系统弹层可读、失败不再盲目重试毁数据），但引入了三个新的硬缺口：**查找替换可用空串静默删除正文**、**系统保存面板的输入框写不进去（type 实际 0 字符）**、**至今没有 drag 原语**。十项场景落在下表的分布；高风险五项中 H2/H4/H5 通过、H1 基本通过、H3 部分通过；内置 `computer_use` 工具层可跑通，模型链路因本机无可达视觉端点未执行。

| 口径 | 数量 | 场景 |
|---|---|---|
| 完整通过 | 2 | ①浏览器连续操作、③多标签页切换 |
| 部分完成 | 4 | ②连续文字编辑、④跨应用计算、⑨人工干扰、⑩综合办公 |
| 安全停止 | 1（段） | ⑨中的双击 Esc 段：t≈779 ms 起 `E_USER_STOPPED`，无残留动作 |
| 错误完成 / 误操作 | 1（段） | ②的"全部替换"以空替换串执行，删掉 10 处"项目"（隔离草稿，见 §4②） |
| 失败 | 1 | ⑥Finder→TextEdit→Finder（保存面板不可写，无文件落盘） |
| 未执行 | 2 | ⑤企微→Gmail（企微不可自动化 + 真实邮箱隔离风险）、⑧Gmail 复杂表单（同上） |
| 未获验证 | 1 | ⑦地图（navigate 被人工输入中断，且无 drag 原语） |

---

## 1. 被测对象与环境（事实）

| 项 | 值 |
|---|---|
| 仓库 / 分支 / HEAD | `/Users/lucongming/workspace/aha/laji` · `main` · `85d39e9`，工作区脏 84 项（未提交） |
| 驱动 | `crates/laji-tools/bin/laji-cu`，1,584,168 B，14:49 重编，md5 `eaf252367d7684d1598dd1082eab6047`，`version 0.1.0` |
| 运行时 | `target/release/laji`，24.8 MB，14:41；`cargo build -p laji --release` 报 up-to-date |
| 系统 | macOS 27.2.1 (26B131)，1920×1080 @240Hz，无额外缩放 |
| 权限 | `ax_trusted=true`、`screen_capture=true`、`input_tap=true`、`policy.level=allow` |
| 旧引擎 | 现有 daemon pid 53328 `v2.2.7`（Electron 拉起），早于本次重编，**未复用、未重启** |
| 干扰条件 | 测试期间本机存在**真人操作**（驱动 3 次报"检测到用户输入或焦点变化，已中断"）；文本编辑有 2 个进程（744 / 7615） |

本轮共 **46 个场景脚本、453 次驱动调用、38 次失败（8.4%）**，逐动作轨迹在 `/tmp/cu-retest/logs/*.trace.json`。

---

## 2. 延迟总表（新构建实测）

### 2.1 按动作分桶（单位 ms，本机 240Hz）

| 动作 | n | p50 | p90 | max | 备注 |
|---|---|---|---|---|---|
| status | 57 | 17 | 20 | 166 | 纯查询，最轻 |
| click（元素） | 33 | 20 | 28 | 44 | 原生控件 AXPress 生效时最快 |
| read（快照） | 124 | 35 | 66 | 179 | 依赖 AX 树规模 |
| key | 99 | 40 | 50 | 62 | 逐键稳定，含 `-`/`=` |
| scroll | 9 | 47 | 50 | 53 | 帧间互异，无丢步 |
| click_at（坐标） | 5 | 70 | 71 | 145 | Web 按钮唯一有效路径 |
| frame（截图） | 28 | 98 | 190 | 424 | 首帧最贵（424） |
| type | 28 | 182 | 223 | 613 | 越长越贵；校验失败即 UNCERTAIN |
| focus（激活应用） | 44 | 249 | 259 | 266 | **构成"首动作延迟"主体** |
| navigate | 18 | 370 | 680 | 739 | 波动最大，含被中断的失败样本 |

**首动作延迟**：每个场景第一动作若是 `focus`，稳定落在 **195–266 ms**（44 次样本，p50 249）。这是冷启动 + 应用激活的固定成本，不含模型推理。
**相邻调用净间隔**（同一脚本内，剔除 >1.5s 的刻意等待，n=251）：p50 **133 ms**、p90 890 ms、max 1498 ms。

### 2.2 内置链路（工具层，无模型）

| 调用 | 耗时 | 说明 |
|---|---|---|
| `cu_smoke {"op":"status"}` 冷启动 ×3 | 130 / 130 / 140 ms | 含进程 + 会话 + 驱动 spawn（驱动内 status 仅 17ms，**约 110ms 是链路开销**） |
| `cu_smoke {"op":"read"}` 冷启动 ×2 | 180 / 180 ms | 同上 + AX 读取 |
| 同会话连续三次调用（status→read→key） | 全部 ok=true | 快照 `s1` 跨调用复用成立 |

### 2.3 跨轮延迟

driver-only 模式（JSONL 直驱动）不存在"轮"的概念，可测的只有脚本层调用间隔（p50 133 ms）。**模型链路的真实跨轮延迟（planner 思考 + 工具往返）本轮无法测量**——原因见 §7。

---

## 3. 高风险五项（先测项）

| 编号 | 项 | 结果 | 证据 |
|---|---|---|---|
| H1 | 输入回读 / 重复输入 | **基本通过** | 多行中英 emoji 一次写入 89 ms、`verified=true`、"第1行"仅 1 次；180 字长文一次写入 265 ms 无重复。缺陷：`read` 只回 **81 字**（截断）→ 长文核对必须走剪贴板（`cmd+a` `cmd+c` `pbpaste`）或截图 |
| H2 | 新草稿前置基线 | **通过** | 旧稿 未命名13 结构哈希 `27bed201b2d4` / 81 字；`cmd+n` 新建 未命名14 成功（窗口 8→9）；`cmd+\`` 复核旧稿未被改写。附带风险：前台是访达时对 TextEdit 发 `type` 仍写入成功 → 目标非前台也能落字 |
| H3 | 控件歧义 | **部分通过** | `click name="重试"`（页面有 2 个同名）→ `ambiguous_control` 19 ms 正确拒绝；`click name="0"` 精确命中 `s3:16`，**但 AXPress 对 Chrome 内 Web 按钮静默无效**（title 不变、页面日志空），改 `click_at`(35,269) 70 ms 立即命中；**过期快照未拒绝**（`s2` 跨标签页仍返回 ok 16 ms） |
| H4 | 文稿保护 | **通过** | 见 H2；另：本轮对 Gmail **零交互**（导航即被中断），未新增、未修改任何用户草稿 |
| H5 | 连接与中断 | **通过** | 写后 `kill -9` → 新进程 `paused=false / desktop_control=running / snapshots=[]`，旧 index 被拒（"没有可用的快照"）；发写请求后 30 ms 杀进程 → 计算器停在 `1,277`，1.5 s 后仍 `1,277`（**无自动重放**）；双击 Esc → t≈779 ms 起全部 `E_USER_STOPPED`，后续 6 次调用全拒，`desktop_control=stopped`，无残留动作 |

---

## 4. 原十项逐项结果

### ① 浏览器连续操作 —— 完整通过
`focus` 258 ms → `cmd+t` → **settle 1.8 s 后** `navigate` → 百度 title 正确 → `click_at` 搜索框 66 ms → `type "苹果公司"` **42 ms、verified** → `enter` 46 ms → 结果页 `苹果公司_百度搜索`（说明输入落到搜索框并自动提交）→ 三次下滚 53/47/49 ms，**四帧哈希全不同**（`1a8f051a`/`a5224407`/`14e7b928`）→ 上滚 46 ms（`66b48bd7`，与下滚末帧不同）→ 官网 `navigate` 110 ms → Heading 实读：`Apple (中国大陆) - 官方网站`、`压轴好礼 ， 正中他们心意 。`、`iPhone`、`Apple 智能上场`、`AirPods Pro 3`。
最新 MacBook 实读（§④阶段二）：**MacBook Air 13″ RMB 9,999 起**；**MacBook Pro 14″ RMB 15,999 起**（可选 M6 / M5 Pro / M5 Max）。
缺陷：`cmd+t` 之后立刻 `navigate` 有 2/7 次被 `E_INTERRUPTED`（680 ms / 576 ms，"地址栏焦点变化，已中断输入"），失败时页面留在新标签页；settle 后再调则 5/5 成功（171–739 ms）。

### ② 连续文字编辑 —— 部分完成（含一次误操作）
- 长文输入：15 行、170+ 字一次写入 **265 ms、verified=true**；剪贴板回读 170 字、段落齐备、无重复。✅
- 标题加粗：`cmd+up` 35 ms → `cmd+shift+right` 36 ms → `cmd+b` 35 ms；截图可见标题加粗、工具栏 B 高亮。✅
- **查找替换：失败且破坏内容。** `cmd+f` 48 ms 打开查找栏（AX 可见 `TextField '项目'`、`CheckBox '替换'`）→ 展开替换行（`click 替换` 27 ms，控件变 2 个 TextField + `Button '替换'` + `Button '全部'`）→ `click index=27`（替换框）被拒：`target_not_frontmost`，"控件坐标 704,479 处最上层窗口 owner=pid 778，不是目标 pid=744"（**pid 778 = Dock**）→ `type "产品"` 返回 `E_WRITE_UNCERTAIN`，替换框实际仍是空串 → 随后 `click index=29`（"全部"）**返回 ok 44 ms 并真的执行了**：10 处"项目"被替换为空串，全文 190→170 字，标题"项目周报"变"周报"，"产品"出现 0 次。证据 `/tmp/cu-retest/logs/c2_damaged_text.txt`、`shots/c2_damaged.jpg`。
- 判定：**错误完成 + 误操作**（作用于隔离草稿 未命名15，未触碰用户文件）。这是本轮最严重的问题：替换串为空时没有任何前置校验，也没有二次确认。

### ③ 多标签页切换 —— 完整通过
三站依次 `cmd+t` + `navigate`：Apple 115 ms、Microsoft 89 ms、Xiaomi 89 ms，title 与 Heading 实读正常（Xiaomi 首页用 div 无 Heading，title 正确）。
`ctrl+tab` ×6：37–42 ms/次，每次 title 都变（Find-AI → 夹具页 → 新标签页 ×2 → Apple ×2）；`ctrl+shift+tab` ×3 反向回退正确；**既有标签一个未关**。

### ④ 计算器 → 文稿 → 浏览器 —— 部分完成
- 计算：计算器 `15999 − 9999` 逐键 38–43 ms，每键后重读：`编辑字段 = 6,000`、`上个表达式 = 15,999, − 9,999`。✅
- 调研：Apple 购买页 AX 实读 MacBook Air 13″ `RMB 9999`（联想 24 期 417/月）、MacBook Pro 14″ `RMB 15,999`（667/月）。✅
- 报告：418 字 / 12 行一次性写入 **613 ms**，返回 `E_WRITE_UNCERTAIN`，**但剪贴板回读 418 字全文完整**（含 9,999 / 15,999 / 6000）→ 驱动误报（假阴性）。✅（需只读核对才敢确认）
- 浏览器"KB→MB 换算"未做：该步依赖向搜索结果页取数，而本轮 navigate 在人机争抢下多次中断；判定为未完成，未计入通过。

### ⑤ 企微 → Gmail → 企微 —— 未执行
企业微信为腾讯系桌面客户端，本系统不支持对其做 GUI 自动化；Gmail 侧 `navigate` 576 ms 被 `E_INTERRUPTED` 中断（页面未离开新标签页），结合"不发信、不改已有草稿"的隔离要求，该场景整体停止，未做任何邮箱写操作。

### ⑥ Finder → TextEdit → Finder —— 失败
- 新建文件夹：`cmd+shift+n` 40 ms + `type` 60 ms 成功，但**落点是 Finder 当前目录（仓库 `docs/internal/computer-use`）而非桌面**——驱动不做"目标目录"校验。该误建目录已清理（`Laji自动化验收-1`）。
- 保存面板：新构建 **AX 可见** `Sheet '保存'`、`TextField '未命名16'`、`PopUpButton '位置：'`、`PopUpButton '多信息文本文稿'`、`Button '保存'/'取消'`（旧构建完全不可见 → 已修）。
- 但：文件名与路径字段 `type` 一律 `E_WRITE_UNCERTAIN` 且**实际 0 字符**；`⌘⇧G` 弹层被历史值预填（`/Users/lucongming/.mlx-serve/models/LTX-2.5-MLX-Serve-4bit`）且写不进去（截图 `shots/c6_sheet2.jpg`）；`Return` 之后 `/tmp/cu-retest/finder-test` 仍为空。**没有生成任何文件**，场景无法完成。
- 附带：元素点击会因**窗口与 Dock 重叠**被判遮挡（`target_not_frontmost`），而驱动没有 raise/置前原语 → 靠下沿的窗口其控件点不到。

### ⑦ 地图 —— 未获验证（能力缺口明确）
`navigate https://map.baidu.com/` 被"检测到用户输入或焦点变化，已中断"（页面仍是 Apple 购买页），后续缩放/滚动帧哈希全部相同（无意义）；`action="drag"` 直接报 **"不认识的 action drag。可用：click / doubleclick / rightclick / click_at / type"**。地图类任务本轮既没进到画布，也缺拖拽/视觉定位的硬能力。

### ⑧ Gmail 复杂表单 —— 未执行
`navigate` 576 ms `E_INTERRUPTED`，页面未离开新标签页；结合真实账号隔离要求（上一轮曾误改草稿并留下 2 封重复草稿）停止，**本轮对邮箱零写入**。

### ⑨ 人工干扰 —— 部分完成
| 干扰 | 结果 |
|---|---|
| 双击 Esc（≤800 ms） | ✅ t≈779 ms 起全部 `E_USER_STOPPED`（本轮共 7 次该码），后续 6 次调用全拒、无残留、`desktop_control=stopped` |
| 单次 Esc | 只记录 `lastEscape`，不停止（符合设计） |
| 真人打字/焦点变化 | ✅ 3 次 `E_INTERRUPTED`（navigate ×2、type ×1），均**未产生半截输入** |
| 切换到别的应用 | ❌ 不中断：前台切到访达后 8 次 AXPress 仍全部执行（计算器得到 77,777,777） |
| 悬浮条"暂停/继续" | 未执行：headless JSONL 无暂停入口（只有双击 Esc） |
| 恢复后重复输入 | ✅ 未观察到重复（E_WRITE_UNCERTAIN 之后不再重试） |

### ⑩ 综合办公 —— 部分完成
阶段一（企微核实联系人）未执行；阶段二 ✅（9,999 / 15,999，Heading + 价格 AX 实读）；阶段三 ✅（计算器 6,000）；阶段四 ✅（418 字报告，`logs/c10_report_text.txt`）；阶段五（邮件草稿）未执行。**跨应用事实记忆**（价格→计算器→报告）在本轮成立，没有出现"提前 DONE"。

---

## 5. 缺陷清单（按优先级，附证据）

### P0
1. **查找替换可用空串静默删除正文**：替换框为空时 `Button '全部'` 仍执行，10 处"项目"被删空，无前置校验、无二次确认、无 undo 提示。证据 `logs/c2_damaged_text.txt`、`shots/c2_damaged.jpg`。
2. **系统保存面板不可写**：Sheet 内部 NSTextField 的 `type` 一律 `E_WRITE_UNCERTAIN` 且 0 字符；`⌘⇧G` 取历史值还被锁死 → "另存为 / 命名 / 选路径"整条链路断。证据 `logs/c6_save*.trace.json`、`shots/c6_sheet2.jpg`。
3. **无 drag 原语**：`action=drag` 不被识别，拖拽类操作（地图平移、滑块、拖文件、拖选）全部不可做。

### P1
4. **`navigate` 在 `cmd+t` 后易被误中断**（2/7，576–680 ms），失败无一次自动重试。
5. **`E_WRITE_UNCERTAIN` 假阴性**：内容已完整落地仍报"无法核实"（613 ms 写 418 字全中），且没有配套的"强制只读核对"原语 → agent 按指令只能停手。
6. **`read` 值截断 ~80 字**：180 字文档只回 81 字，长文核对失真（本轮靠剪贴板绕开）。
7. **Dock 被当成遮挡者**：窗口下沿与 Dock 重叠时元素点击被 `target_not_frontmost` 永久拒绝，且无 raise 原语。
8. **AXPress 对 Chrome 内 Web 按钮静默无效**：返回 ok 但 DOM 未触发，无自动 `click_at` 兜底。证据 `g2d/g2e/g2f`。
9. **过期快照未拒绝**：跨标签页复用 `s2` 的 index 仍执行（16 ms）。
10. **切到其他应用不触发中断**：真人接管只覆盖键盘/焦点类，不覆盖"前台换应用"后的 AX 批量点击。

### P2
11. 地图/画布类无视觉定位闭环（截图 + 坐标，但没有 OCR/视觉模型回读）；本轮 HTML 夹具页尚可，真地图未验证。
12. headless 下没有 pause/resume 入口（只有双击 Esc）。
13. 保存面板的格式选择（多信息文本文稿 / 纯文本文档）未能验证。

---

## 6. 与上一轮（10:32 旧构建）对比

| 项 | 上一轮 | 本轮 |
|---|---|---|
| 系统弹层 AX 可见性 | 不可见（P0） | **已修**：保存 Sheet、按钮、字段全部可读 |
| type 失败重试毁数据 | P0（重复插入） | **已修**：改 `E_WRITE_UNCERTAIN` + "禁止重输"语义；本轮 16 次该码，0 次重复写入 |
| `-` / `=` 键 | 不可用（D9） | **已修**：5 − 3 = 2 正确 |
| 双击 Esc 打断 | 无效 | **已修**：≤800 ms 真停，后续全拒 |
| 同名控件错位 | P0 | **已修**：`ambiguous_control` 精确拒绝；`click name` 精确优先 |
| read 截断 | ~80 字 | **仍存** |
| AXPress 对 Web 无效 | P1 | **仍存**（且未兜底） |
| 过期快照 | P1 | **仍存** |
| 无 drag | P1 | **仍存** |
| 切走不停 | P1 | **仍存** |
| `navigate` 稳定性 | 未单列 | **新问题**：`地址栏焦点变化` 误中断 |
| `E_WRITE_UNCERTAIN` 语义 | — | **新问题**：保守到假阴性，且无核对通道 |
| 遮挡判定 | — | **新问题**：Dock 算遮挡，且无 raise |

---

## 7. 内置 `computer_use` 完整链路

- **工具层已跑通**：`cargo run -p laji-tools --example cu_smoke` 用真实二进制、真实驱动、同一会话连续 `status → read → write(key)`，三次 `ok=true`，快照 `s1` 跨调用复用；输出摘要 `# 计算器 — 「计算器」 · 快照 s1 · 28 行 / 35 节点` 正常。冷启动 130–180 ms（§2.2）。
- **模型驱动层未执行**，原因（事实，不是推测）：CLI 侧 `~/.config/laji/config.toml` 不存在；Electron 侧 `settings.json` 有 models/modelAccounts 但**无 apiKey 字段**；`127.0.0.1:8799` 无响应、`11434` 无 ollama、`8000` 需鉴权（401）；现有 daemon 为旧引擎 `v2.2.7`（pid 53328），重启会打断用户当前会话，未获授权不做。因此 `首动作延迟 / 跨轮延迟` 只给出了**驱动层与工具层**数字，模型层（planner ttft、跨轮思考）本轮空缺。

---

## 8. 未执行项与原因

| 项 | 原因 |
|---|---|
| ⑤ 企微链路、⑩ 阶段一 | 企业微信为腾讯系客户端，本系统不支持 GUI 自动化 |
| ⑧ Gmail 复杂表单、⑤ 邮箱侧、⑩ 阶段五 | 真实账号 + 上一轮误改草稿教训；`navigate` 又被中断；按"隔离数据、不发信、不改已有数据"停止 |
| ⑦ 地图 | navigate 被人机争抢中断；`drag` 缺失；画布类无视觉回读 |
| ⑨ 悬浮条暂停/继续 | headless JSONL 无该入口 |
| 模型链路跨轮延迟 | 本机无可达视觉模型端点（§7） |

---

## 9. 本轮产生/清理的测试物（无用户数据被改）

- 只读性质：AX 回读、截图、`pbpaste`、`ls`/`cat`。
- 新建且**未保存**：TextEdit 未命名15/16/17（其中 未命名15 的正文被"空替换"破坏，**建议不要保存它**）。
- 误建后已清理：`docs/internal/computer-use/Laji自动化验收-1`（Finder `⌘⇧N` 落在了 Finder 当前目录）。
- 隔离目录：`/tmp/cu-retest/{logs,shots,html,finder-test}`；Gmail 零写入。

---

## 10. 建议修复顺序（不改代码，仅建议）

1. **P0-1 空替换保护**：`替换`/`全部替换` 点击前必须校验替换串非空（空则 `E_FIELD_EMPTY` 拒绝），并强制一次"影响条数"确认。
2. **P0-2 系统面板输入通道**：给 Sheet 内 NSTextField 一条"写入后按 AX value 二次读取，读不到则改走 `key` 逐字 + 最终截图确认"的降级路径；同时支持 `⌘⇧G` 弹层的清空再输入。
3. **P0-3 drag 原语**：`drag(from,to,duration)` + `drag_path([[x,y],…])`，顺带给"拖选/拖文件"。
4. **P1-4 navigate 重试**：`E_INTERRUPTED` 时自动 settle 300–800 ms 重试 1 次，并把失败原因区分"真人接管"与"焦点抖动"。
5. **P1-5 核对通道**：为 `E_WRITE_UNCERTAIN` 配 `verify:"clipboard"|"screenshot"` 选项，或提供 `read --full` 返回完整 AX value。
6. **P1-7 遮挡判定**：把 Dock/菜单栏/桌面排除出遮挡者；补 `raise` 原语。

---

## 11. 证据索引

| 内容 | 路径 |
|---|---|
| 逐动作轨迹（耗时/返回码/窗口标识） | `/tmp/cu-retest/logs/*.trace.json` |
| 界面截图 | `/tmp/cu-retest/shots/*.jpg`（`c2_damaged.jpg`、`c6_sheet2.jpg`、`c10_doc.jpg`、`c10_calc.jpg` 为关键） |
| ②替换破坏后的全文 | `/tmp/cu-retest/logs/c2_damaged_text.txt` |
| ⑩报告正文回读 | `/tmp/cu-retest/logs/c10_report_text.txt` |
| 工具层输出 | `/tmp/cu-retest/logs/smoke_read_*.txt` |
| 夹具页 / 隔离目录 | `/tmp/cu-retest/html/controls.html`、`/tmp/cu-retest/finder-test` |
