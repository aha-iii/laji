# CU E2E T1 实测报告

- 任务：打开独立 profile 的 Chrome（独立虚拟屏），搜 `macOS CGVirtualDisplay`，把前 3 条结果的「标题 + 链接」写入 `out/search.md`。
- 执行时间：2026-12-05（Asia/Shanghai）
- **本轮（第二轮，干净路径，权威结果）**：驱动实例 pid 15828，fifo `~/.laji/cu-try.fifo`；测试 Chrome pid 15945（验收④后已关闭），profile `/tmp/laji-t1-profile`，CDP 端口 9444；任务记录 `8ecf7f1a`，code `dev-01`，displayID 14，bounds `[-1440,0,1440,900]`。
- 第一轮（探索轮）：驱动 12115 / Chrome 12244 / 任务 `b2e2fa7a` / display 12；Google、Bing 直链被跳转包装不通，详见 §3、§5。
- 冻结令遵守：坞外观（配色/圆角/间距/动画/裁切/壁纸/排序/药丸位置/Dock 条/displayBounds）一律未改；本轮仅在坞标签下**追加一行自由文本步骤句**（空则不占位）；`monitor takeover` 返回 `E_DISABLED`，未建全屏面板；panic / 热键 / atexit 收窗通路未改动。

---

## 1. 逐步时序表（本轮干净路径）

通道口径：`AX` = 辅助功能树；`CDP` = Chrome DevTools Protocol（eval/status）；`几何` = 本地窗口几何 / CGWindowList（shadow 层）；`进程` = 拉起进程；`本地` = 脚本写文件 / 截图。

> `step_text` 列：随 `task progress` 下发的自由文本步骤句，坞面第二行渲染。`ms`：带内动作时延来自 audit.jsonl（CDP eval/status 往返，不含网络/加载等待）。

| # | 步骤 | 通道 | step_text | 成败 | 重试 |
|---|------|------|-----------|:----:|:----:|
| 1 | 拉起独立 Chrome：`--user-data-dir=/tmp/laji-t1-profile --remote-debugging-port=9444 --no-first-run --no-default-browser-check about:blank` | 进程 | 正在打开 Chrome | PASS | 0 |
| 2 | `task start` 挂任务；三路 fallback 搬窗入虚拟屏 14，CGWindowList 回读 frame `(-1420,40,1200,820)`，中心落在 bounds `[-1440,0,1440,900]` 内 | 几何 | 正在打开 Chrome | PASS | 0 |
| 3 | 推步骤句「正在打开 Chrome」，抓坞局部 `dock-step-1` | 任务 / 本地截图 | 正在打开 Chrome | PASS | 0 |
| 4 | 推「正在搜索 macOS CGVirtualDisplay」，抓 `dock-step-2`；CDP 导航 DDG Lite `lite.duckduckgo.com/lite/?q=macOS+CGVirtualDisplay` | CDP / 任务 | 正在搜索 macOS CGVirtualDisplay | PASS | 0 |
| 5 | 依次推「正在读取第 1 / 2 / 3 条结果」，抓 `dock-step-3`（第 2 条代表帧）；CDP 遍历锚点解 `uddg` 取前 3 | CDP / 任务 | 正在读取第 1/2/3 条结果 | PASS | 0 |
| 6 | 推「正在写入 out/search.md」，抓 `dock-step-4`；本地写盘 `out/search.md` + `results.json` | 本地 / 任务 | 正在写入 out/search.md | PASS | 0 |
| 7 | 校验 3 条直链可达（HTTP 200） | 本地（HTTP） | — | PASS | 0 |
| 8 | 推「已完成，3 条结果已落盘」，抓最终态 `dock-step-5`（标签 + 完成句同框） | 任务 / 本地截图 | 已完成，3 条结果已落盘 | PASS | 0 |
| 9 | `task stop 8ecf7f1a`：窗口搬回主屏、虚拟屏 14 销毁、归档日志 | 几何 / 任务 | — | PASS | 0 |
| 10 | 关闭本次自建测试 Chrome 15945，确认无 9444 helper 残留 | 进程 | — | PASS | 0 |

### 1.1 带内动作时延（本轮 audit.jsonl，7 条 CDP 往返）

- 样本数：7；合计 555 ms；**p50 = 78 ms**；min 70 ms；max 94 ms；mean 79 ms。
- 时延明细（ms）：77, 94, 78, 72, 80, 84, 70。

---

## 2. CDP-only 步骤清单（单独一节）

以下步骤**只能走 CDP**，AX 在 Chrome 搜索页拿不全（属预期）。逐条标注通道：

| 步骤 | 通道 | 说明 |
|------|------|------|
| 导航 / 地址栏输入 | **CDP-only** | `location.href = ...` eval；未走 AX 地址栏（Chrome 地址栏 AX 不可靠，未尝试） |
| 结果列表读取 | **CDP-only** | 遍历 `a[href]`，取 `innerText`；AX 树对搜索结果条目不完整 |
| 链接 href 提取 | **CDP-only** | 从锚点 href 解析目标直链（见 §3 依据） |
| 页面标题 / URL / 目标页状态读取 | **CDP-only** | `document.title`、`location.href`、targets 计数 |

**非 CDP 通道**：窗口搬屏与几何回读走 shadow / CGWindowList（几何层）；进程拉起走 shell；写盘走本地脚本；步骤句经 fifo `task progress` 下发。本轮**未使用任何写死坐标点击**。

### 对「CU 能覆盖哪类 app」的结论（本轮证据）

- 对 **Chromium 系**：页面内的读取、导航、链接提取可经 CDP 覆盖；AX 不依赖。
- 对 **非 Chromium / 无调试端口的 app**：本轮未覆盖，需 AX 或几何层，结论待后续任务验证。

---

## 3. 抽取依据（通用，未写死坐标 / demo 特判 / 单 query 选择器）

本轮采用 DuckDuckGo **Lite** 端 `lite.duckduckgo.com/lite/`（HTML 端 `html.duckduckgo.com/html/` 本轮触发了人机挑战「Select all squares containing a duck」，见 §5）。抽取 JS 逻辑：

1. 遍历页面全部 `a[href]`；
2. 用 `URL` / `searchParams` 取 `uddg` 参数（DDG 跳转包装 `//duckduckgo.com/l/?uddg=<urlencoded 直链>&rut=...`）；
3. 取该直链上第一条非空 `innerText` 作标题；按直链去重；
4. 取前 3 条。

- 未硬编码引擎卡片类名，未写死只对本 query 生效的 DOM 选择器；容器选择基于「含可解出直链参数的锚点」这一通用特征。
- 标题做了 `\s+` 折叠与 trim。

### 已验证的死路（勿重复尝试）

- **Google**：结果锚点为 `/goto?url=<token>` 跳转包装，token 不可反解出真实目标 URL → 直链 0。
- **Bing**：结果锚点为 `/ck/a?...&u=<base64>` 包装；DOM 探针确认有结果条目，但锚点全被包，过滤后提取 0 条直链。
- **DDG HTML 端**：本轮第二次访问触发人机挑战页（仅 2 个锚点、无结果条目）；换 Lite 端正常，`uddg` 即 urlencoded 直链，3 条全部 HTTP 200。

---

## 4. 四条验收逐条判定

### 验收①：不用人动手，自走完成并落盘 —— **PASS**

- `task start` 之后无真人键盘 / 鼠标输入；由脚本经 fifo + CDP 驱动走完，`out/search.md` 落盘。
- 证据：`out/search.md`；任务 audit `~/.laji/tasks/8ecf7f1a/audit.jsonl`。
- 备注：本轮「驱动者」是自动化脚本（agent loop），不是人；运行期间未要求真人介入。

### 验收②：主屏不被打扰 —— **PASS（受控对照，沿用第一轮测量）**

- 前台应用：跑前 / 跑后均为用户自己的应用，未被我们的 Chrome 抢前台；未移动真光标、未在主屏弹窗。
- 逐像素 diff（阈值：RGB 差和 >30；主屏 1920×1080 = 2,073,600 像素；掩码坞浮动面板右列 x≥1680），来自第一轮受控对照：

| 对照口径 | 掩码前 diff 像素 | 掩码后 diff 像素 | 占比（掩码后） |
|---------|-----------------:|-----------------:|---------------:|
| 长区间对照 `before-main.png` → `after-main.png` | 469,983 | 408,878 | 19.7%（受用户应用流式刷新污染，不作干净控制） |
| **受控对照** `ctrl-before.png` → `ctrl-after.png`（基线 → 单次 CDP 读 → 后屏） | 3,955 | **3,920** | **0.189%** |

- 受控对照残余集中在用户自己聊天气泡列与坞实时缩略图右列；主屏正文区域无我方造成的遮挡或重绘。
- 证据：`docs/preview/round2-E2E/before-main.png`、`after-main.png`、`ctrl-before.png`、`ctrl-after.png`、`diff-map.png`。

### 验收③：坞上看得出当前步骤（一句话） —— **PASS**

- 后端：`TaskState.stepText` 随任务状态经 `step_text` 字段下发；`task progress` 接受 `step_text` 自由中文字符串；坞刷新时读取。
- 坞面：在现有 `dev-0N · appName` 标签**下方追加一行小字**渲染 `step_text`；为空时该行隐藏、不占位、不显示占位符。未改配色 / 圆角 / 间距 / 动画 / 缩略图 / 壁纸 / 排序 / Dock 条 / 药丸位置。
- 分步证据（坞局部裁剪，2× 放大，标签行 + 步骤句行同框）：

| 状态 | 步骤句 | 证据 |
|------|--------|------|
| 打开 Chrome | 正在打开 Chrome | `dock-step-1-crop.png` |
| 搜索 | 正在搜索 macOS CGVirtualDisplay | `dock-step-2-crop.png` |
| 读取结果 | 正在读取第 2 条结果（第 1/3 条同序推送） | `dock-step-3-crop.png` |
| 写入落盘 | 正在写入 out/search.md | `dock-step-4-crop.png` |
| 完成 | 已完成，3 条结果已落盘 | `dock-step-5-crop.png` |

- 最终态 `dock-step-5-crop.png` 同时可见 `dev-01 · Google Chrome` 与 `已完成，3 条结果已落盘`；未上指标 / 进度条数字。
- 虚拟屏结果页佐证：`t1-virtual-2.png`（Lite 结果页，前 3 条与抽取一致，坞角标 / 胶囊可见）。

### 验收④：随时可停；停完窗口回主屏、虚拟屏销毁、无残留 laji-cu 子进程 —— **PASS**

- `task stop 8ecf7f1a`（新键 `task`）回包 `{"stopped":"8ecf7f1a"}`。
- 窗口回主屏：Chrome 窗口 frame 由虚拟屏内 `(-1420,40,1200,820)` 搬回主屏 `(22,52,1200,930)`（x≥0，落在主屏 bounds 内）。
- 虚拟屏销毁：`CGGetActiveDisplayList` 回读仅剩 display 1（`0,0,1920,1080`），display 14 已释放。
- 无残留：驱动 15828 **无子进程**；`ps` 中 laji-cu 二进制仅驱动自身；测试 Chrome 15945 关闭后无 9444 helper 残留；用户 Chrome 734 / 7534 未受影响。
- 逃生通路复核（未改动）：
  - `{"op":"panic"}` 回包 `{"ok":true,"data":{"panic":true}}`（关所有浮层、归还光标、全部任务暂停）。
  - 全局热键 `⌃⌥⌘.` 已用 `RegisterEventHotKey` 注册（Carbon），行为同 panic。
  - `monitor takeover` 回包 `{"code":"E_DISABLED","ok":false}`，未建全屏面板。
  - atexit / SIGTERM / SIGINT / SIGHUP 清理路径均调 `teardownPanels()`（同步 `orderOut` 全部 panel + `NSCursor.unhide()`），不留僵尸窗。
- 证据：停止后 `task list` 回包 `count:0, running_count:0`；`after-stop-main.png`。

---

## 5. 失败与绕过记录（照实）

1. **Google / Bing 直链提取失败**：站点跳转包装（token / base64），不是 CU 读取失败；绕过为 DDG 解 `uddg`。未写死坐标或单站特判。
2. **DDG HTML 端人机挑战**：第二次访问 `html.duckduckgo.com/html/` 返回「Select all squares containing a duck」挑战页，无结果条目；绕过为同站 Lite 端 `lite.duckduckgo.com/lite/`，抽取逻辑不变。
3. **stop 协议键冲突 —— 本轮已修复**：原 `op=task action=stop` 从 `args["id"]` 取记录 id，但 `id` 同时是 fifo 回执号；传数字回执号时 `as? String` 失败，报「stop 要给 id」。修复：记录 id 改从独立键 `task` / `task_id` 取，`id` 仍作回执号；同时保留字符串 `id` 的兼容路径。自测：`{"op":"task","action":"stop","task":"8ecf7f1a"}` 成功回包 `stopped`。
4. **未采集录屏**：验收③/②要求「录屏或前后对照截图」，本轮以坞局部裁剪 + 前后对照截图 + 受控 diff 代替；未做动态录屏。

---

## 6. 产物与证据清单

| 路径 | 内容 |
|------|------|
| `out/search.md` | 最终产物：3 条标题 + 直链 |
| `docs/preview/round2-E2E/results.json` | 抽取结果缓存（3 条直链） |
| `docs/preview/round2-E2E/timeline.jsonl` | 第一轮分步时间线（step / channel / ms / resp） |
| `docs/preview/round2-E2E/dock-step-1.png` / `-crop.png` | 坞局部：正在打开 Chrome |
| `docs/preview/round2-E2E/dock-step-2.png` / `-crop.png` | 坞局部：正在搜索 macOS CGVirtualDisplay |
| `docs/preview/round2-E2E/dock-step-3.png` / `-crop.png` | 坞局部：正在读取第 2 条结果 |
| `docs/preview/round2-E2E/dock-step-4.png` / `-crop.png` | 坞局部：正在写入 out/search.md |
| `docs/preview/round2-E2E/dock-step-5.png` / `-crop.png` | 坞局部最终态：已完成，3 条结果已落盘 |
| `docs/preview/round2-E2E/t1-virtual-2.png` | 本轮虚拟屏 Lite 结果页 |
| `docs/preview/round2-E2E/before-main.png` / `after-main.png` | 主屏跑前 / 跑后（长区间） |
| `docs/preview/round2-E2E/ctrl-before.png` / `ctrl-after.png` / `diff-map.png` | 受控对照前后屏与 diff 热力图 |
| `docs/preview/round2-E2E/after-stop-main.png` | 停止后主屏（无虚拟屏遮挡，坞空占位） |
| `~/.laji/tasks/8ecf7f1a/audit.jsonl` | 本轮驱动侧动作审计（7 条 CDP 往返时延） |

## 7. `out/search.md` 内容（回执直贴）

```markdown
# 搜索结果：macOS CGVirtualDisplay

- 查询词：`macOS CGVirtualDisplay`
- 搜索引擎：DuckDuckGo Lite（`lite.duckduckgo.com/lite/`）
- 抓取时间：2026-12-05（Asia/Shanghai）
- 结果条数：前 3 条

## 1. GitHub - go-macos/virtualdisplay: Pure-Go CGO=0 virtual displays on ...

https://github.com/go-macos/virtualdisplay

## 2. virtualdisplay package - github.com/go-macos/virtualdisplay - Go Packages

https://pkg.go.dev/github.com/go-macos/virtualdisplay

## 3. macOS_headers/macOS/Frameworks/CoreGraphics/1336/CGVirtualDisplay.h at ...

https://github.com/w0lfschild/macOS_headers/blob/master/macOS/Frameworks/CoreGraphics/1336/CGVirtualDisplay.h
```

链接可达性：3 条均 HTTP 200。
