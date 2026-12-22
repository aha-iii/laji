# Computer Use 真机复测 · R8 主判定轮（2026-12-21）

> 被测物：`crates/laji-tools/bin/laji-cu`（headless 驱动）、`target/release/laji`（引擎）。本轮只测驱动层 JSON 行协议，未跑模型/引擎链路（本机无 apiKey）；不改代码、不 commit/push。
> 场景：macOS 27.2.1，1920×1080@240Hz。开工 front=豆包 `com.bot.pc.doubao` pid 6415，`paused=false`、`policy.level=allow`。

## 0. 冻结门（被测物在测期间不得变化）

| 阶段 | 时间 | cu md5 | engine md5 | cu 字节 | engine 字节 | 脏文件 | HEAD | cargo/rustc |
|---|---|---|---|---|---|---|---|---|
| start | 12:24:04 | `ff266f34300949c104a1838785e54609` | `77aa32770165efa4ab618972eacff9af` | 1,745,896 | 25,214,800 | 98 | `85d39e9` | 无在跑 |
| end | 12:34:33 | `ff266f34300949c104a1838785e54609` | `77aa32770165efa4ab618972eacff9af` | 1,745,896 | 25,214,800 | 98 | `85d39e9` | 无在跑 |

**判定：start/end 二进制、字节、HEAD 全部一致 → R8 有效。** 原始输出 `r8/build_gate_start.json` / `r8/build_gate_end.json`。

> 与 R6/R7 被测构建 `0137caa3…` 不同：Notes 分支已从 `selectedInsertion` 硬 guard 改为 `editorTarget(input)`（`interaction.swift:393`，读 `AXNumberOfCharacters` + `editorInsertion` 兜底）。本轮 ① 判定该兜底是否生效。

---

## ① 备忘录 P0（三子项 + 既有正文分支）

探针：只读 Swift `/tmp/cu-retest/r8/axprobe.swift`（编译产物 `r8/axprobe`），dump 聚焦 `AXTextArea` 的 role/subrole、`AXValue` 长度、`AXNumberOfCharacters`、`AXSelectedTextRange`（CFRange/nil）、`AXSelectedTextRanges`、`AXInsertionPointLineNumber`、value/选区是否 settable。

### a) 只读选区（R7 笔记打开态，3 次探针，未手动点击）

| 次序 | selection | location | length | numberOfCharacters | value 长度 | 选区 settable |
|---|---|---|---|---|---|---|
| a0 | CFRange(55, 0) | 55 | 0 | 55 | 54 | true |
| a1 | CFRange(55, 0) | 55 | 0 | 55 | 54 | true |
| a2 | CFRange(55, 0) | 55 | 0 | 55 | 54 | true |

- 选区**不是 nil、不是 0/0**：是落在文档末尾的 `location=55, length=0`；`AXNumberOfCharacters=55`，`AXValue` 长度 54（emoji 🙂 计宽差异）。
- 选区/value 均 settable。

### b) 手动点进正文再 type（新建空笔记）

- 流程：`cmd+n` 新建 → 探针（点击前选区）→ 坐标点击正文中心 `[1202, 548]` → 探针（点击后）→ `type` 写串 `R8-B 手动点击正文 Hello 🙂 《尾标 R8-B-END》`。
- 结果：**`via=notes_paste`，`verified=true`**；剪贴板前后未变（392 字符，unchanged）。
- 回读：驱动快照未暴露该空笔记正文 TextArea（`ta_index=null`）；**地面真值**为备忘录标题 = 整串（截图 `shots/r8_notes_b_after.jpg`），即文本已落地。
- 注意：探针在写入后回读 `numberOfCharacters=0`、selection `0,0`，与地面真值不符——该 AX 文本区是一层未同步富文本回显壳，回读以标题/截图为准。

### c) 纯文本新建笔记

- Notes 格式菜单**未提供「制作纯文本」切换项**；驱动 `makeBlankDocumentPlain`（`helper.swift:331`）只支持 TextEdit。本子项在 Notes 内无可执行目标，**未覆盖**；纯文本分支应在 TextEdit 场景另测。

### d) 既有正文分支（R7 夹具笔记追加后缀）

- 流程：坐标点开 R7 行 → 探针核对焦点在 R7（含 `MARKER-R7-PASTE-END`）→ `type` 追加 ` R8-SUFFIX-001`。
- 结果：**失败，`code=E_WRITE_UNCERTAIN`**（「AX_PENDING 输入已下发，无法核实内容。请只读核对，禁止重输…」），`via=null`、`verified=null`。
- 回读/地面真值：探针仍为 R7 原文（`numberOfCharacters=55`，未追加）；备忘录标题仍为原 R7 串（截图 `shots/r8_notes_d_after.jpg`）。**后缀未落到既有非空正文上。**

### 三选一结论

| 选项 | 是否命中 | 证据 |
|---|---|---|
| 兜底生效 | 部分 | 空笔记（b）经 `notes_paste` 落地、`verified=true`，标题/截图核对一致 |
| 兜底也失败 | 是（非空正文） | 既有 R7 笔记追加 `E_WRITE_UNCERTAIN`，回读/标题均未出现后缀 |
| 文字被写入但被丢弃 | 否 | 回读不是空壳空值；非「写入后丢弃」，而是写入后未能核实、未落地 |

**判定：兜底在空正文上生效；在非空既有正文上追加失败（核实不过、未落地）。** 现有正文快照行（R7）未被改动，夹具保留。

---

## ② 遮挡闭环

### 访达列表视图双击

- 前置：`open /tmp/cu-retest/r6/fixture` → ⌘2 切列表视图（`cmd+2` 返回 `ok=true`）。
- Finder 窗口 bounds：`x=500, y=166, w=920, h=436`（标题 `fixture`）。
- doc.pdf 行：快照行定位（`index`），双击坐标 **`at=[572.5, 261]`**（落在 Finder 窗口内）。
- 结果：**`ok=true`**；Preview 进程拉起 **pid 57895**；回读窗口标题 **`doc.pdf – 页码：1/3`**；**截图未留存**（`/tmp/cu-retest/r8/shots/` 为空），结论以 `read` 回读的窗口标题 `doc.pdf – 页码：1/3` 为硬证据。
- 备注：探针按行取 bounds 在 Settings/ Finder 侧栏受隐藏菜单/脱靶元素干扰，未取到干净的行帧；可见性以点击点落在 Finder 窗口内为准。

### 本地 canvas 拖动 3 次

- 夹具：`/tmp/cu-retest/r8/html/canvas.html`（记录 down/move/up/dx/dy）。
- 3 次拖动均 **`ok=true`**，无 `E_OCCLUDED`、无 `target_not_frontmost`：

| 次 | down | move | up | dx | dy |
|---|---|---|---|---|---|
| 0 | 1 | 4 | 0 | 30 | 12 |
| 1 | 2 | 8 | 0 | 30 | 12 |
| 2 | 3 | 12 | 0 | 30 | 12 |

- 拖动落点未被系统层（Dock/通知中心）遮挡拦截；未触碰用户百度地图标签。

---

## ③ 系统设置侧边栏「键盘」行 AX 角色链

- 驱动快照（snapshot `s1`）：**行 `[103] Button "键盘"`**（`rows=148`，value 为空）。
- 代码口径：`validateObservedControl` 在 `helper.swift:1056` 做 role 等值校验——点击时 `label(element)` 回读的 role 与快照 `control.role` 不等即抛 `stale_control [role]`。
- 活 AX 子树探针：受隐藏 `AXMenuItem` / 脱靶零帧元素干扰，本轮**未取到干净的「容器行 vs 内部按钮」角色链**（探针 row 模式首匹配落到 offscreen 菜单）。
- 结合 R7 复现（键盘 5/5 + index 2/2 均 `[role]`；通用/外观/显示器正常）：问题稳定在键盘行、行特异。
- **落点建议（代码位置）**：倾向**改 stale 判定口径**（`helper.swift:1055-1061`），以「同一 AX 句柄 + 名称」比对，而非行标签 role 等值；read 侧可同时保留「元素 role」与「展示标签 role」。待活子树取证补齐后再定是否需改 read 输出。

---

## ④ AXPress 结果态（已派发 ≠ 已生效）

| 例 | 目标 | 派发 ok | 界面值 before | after | 是否真变 | 备注 |
|---|---|---|---|---|---|---|
| Chrome 页面按钮 | `A页按钮`（a.html） | true | 计数 `0` | 计数 `0` | **否（未变）** | `via=ax` AXPress 已派发，但 DOM 点击未触发，计数停留 0；标题 `CU-快照-A页` |
| 计算器按键 | 数字/运算符 | true | 表达式回读 | 延迟/部分 | 部分 `changed=false` | 结果字段 AX 未干净回读（见 ⑥），1 次 `target_not_frontmost` |
| 访达/Notes 工具栏 | — | — | — | — | — | **本轮未覆盖** |

- 证据：Chrome AXPress 下发后界面值未变，印证「AXPress 成功 ≠ 控件生效」；计算器侧存在按下未反映的按键。

---

## ⑤ Safari / Photos / Freeform

| 应用 | 动作 | 前台/窗口 | 状态变化 |
|---|---|---|---|
| Safari | 打开本地 `a.html` | front Safari pid 58318；窗口标题 `CU-快照-A页`（rows 21） | 是，夹具页加载 |
| Photos | 打开 `fixture.png` | front 一度仍 Safari；进程 Photos pid 58351 后起；窗口标题 `最近保存 – 1,012张照片…`（rows 255） | 是，图库窗口打开 |
| Freeform | 启动 | front Safari；进程 Freeform pid 58367 后起；欢迎页 `欢迎使用“无边记”` + `继续` 按钮 | 启动到欢迎门，**未新建看板/加形状** |

- 备注：Photos/Freeform 启动慢于 1.6s，首轮 read 报「未找到进程」；二次 read 已见窗口。Freeform 被欢迎对话框拦住，未完成形状/笔迹动作。

---

## ⑥ 计算器 ≥20 步长链

- 记录 **17 步**（未达 20 步目标）：清除 → 1 2 3 4 → 加 → 5 6 7 8 → 等于 → 乘 → 3 → 等于 → 加 → 9 9。
- 结果：**1 次 `target_not_frontmost`**（最上层 owner=pid 59244（Chrome），非计算器 pid）；其余派发 `ok=true`。
- 回读异常：快照「编辑字段」StaticText 是表达式编辑回显，非结果字段；按键后部分显示未刷新（`changed=false`），中间一度出现结果 `730`。**计算器链判 inconclusive**，需改用结果 AX 元素/截图逐键核对后再下结论。

---

## 环境受阻样本（不计通过 / 不计失败）

- Photos、Freeform 首轮 read：进程尚未起，「未找到 bundle」——属启动时延，非动作失败。
- 计算器 1 次 `target_not_frontmost`：前台被 Chrome 占据，未派发。
- （R7 遗留）备忘录首次 `cmd+n`/`cmd+v` 被前台守卫 `E_REOBSERVE` 拒绝，不计入本轮。

## 证据清单（`/tmp/cu-retest/r8/`）

- 门：`build_gate_start.json`、`build_gate_end.json`
- 轨迹：`logs/r8_notes.trace.json`（①a）、`logs/r8_notes_b.trace.json`（①b）、`logs/r8_notes_d.trace.json`（①d）、`logs/r8_finder.trace.json`（②访达）、`logs/r8_canvas.trace.json`（②拖动）、`logs/r8_calc.trace.json`（⑥）、`logs/r8_apps.trace.json`（⑤）
- 截图（实际落盘位置 `/tmp/cu-retest/shots/`）：`r8_lock.jpg`、`r8_notes_b_after.jpg`、`r8_notes_d_after.jpg`、`r8_preview_pv.jpg`；**访达双击场景无截图**；R9 全程 headless 未截图，证据为 trace + AX 探针 JSON
- 探针：`axprobe.swift` / `axprobe`；夹具 `html/canvas.html`、`html/fixture.png`
