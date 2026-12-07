# CU 接管链路耗时实测（round2 后段）

> 原则：先量再改。本文只记录实测数字与三处可疑设计的验证结论，不含优化实现。
> 测量环境：虚拟屏 1440×900（displayID 94），靶 CUTarget；cua 支路经 `cua-driver call` CLI，native 支路合成 CGEvent 回灌。
> 采样：RPC / 抓帧各 12 次取 p50；面板端到端段受面板被 Electron 遮挡、回灌后被全局监听判外部点击自动退出影响，未能做满 ≥10 次干净采样（见文末「未完成与卡点」）。

## 一、任务 A：搜索「悠悠pi 皮肤 工作台」取证

### 结论（三行）
1. Bing 国内版返回 83,200 条结果，但**没有**名为「悠悠pi 皮肤 工作台」的明确产品；结果全是分词散配。
2. 命中条目：悠悠有品（CS2 饰品交易/租赁 youpin898）、「悠悠」汉语词条百科、uu898 网游交易平台、萌娘百科角色「悠悠」、轻小说角色「芸芸」——与「皮肤 / 工作台」均不对应。
3. 「pi」未检索到独立产品名，疑似「皮」拼音或口误；**按现有证据判为搜不到确切所指**，未凑结果。

### 取证截图
- 结果页（隔离 Chromium 内 Bing 搜索原样）：`docs/preview/round2-E2E/a-browser-results.png`
- 虚拟屏整屏：`docs/preview/round2-E2E/a-virtual-full.png`（本 pass 虚拟屏挂的是 CUTarget；浏览器未注册/搬入该虚拟屏，见卡点）
- 面板区域：`docs/preview/round2-E2E/a-panel-crop.png`（本 pass 面板被 Electron 遮挡，裁到的是遮挡层 + 坞格缩略图）

### 浏览器隔离性
- 浏览器由 cua `browser_prepare(allow_launch:true, profile.isolated_new)` 拉起，`--user-data-dir` 为 driver 自有临时 profile；回执 `copied_profile_data:false / created_profile:true / reused_driver_profile:false`。
- 用户 Google Chrome 的 30 个进程未被改动、未被附加；CuaDriver daemon 49296/49297 保留未停。

### 各步耗时（ms，单次）
| 步骤 | 耗时 | 说明 |
|---|---:|---|
| 解析浏览器 target/tab（get_browser_state） | 146.1 | 预备绑定 |
| 导航到 Bing 搜索 URL（browser_navigate） | 884.7 | 含页面加载 |
| 读结果页状态（get_browser_state） | 206.6 | 不含页面截图编码 |
| 取结果页窗口截图（get_window_state，含 AX 树 + 1200×935 PNG b64） | 2222.8 | 偏重，见怀疑点②旁注 |

## 二、任务 B：四段点击链路耗时

### 2.1 原始测量（cua 支路，N=12，p50 / p90 / mean / min，单位 ms）

| 调用 | p50 | p90 | mean | min |
|---|---:|---:|---:|---:|
| `list_windows`（列靶窗） | 35.9 | 41.2 | 36.7 | 31.1 |
| `get_window_state`（AX 树 + 截图快照） | 95.8 | 105.0 | 98.4 | 78.5 |
| `click`（post_action_wait 默认） | 208.4 | 277.7 | 262.7 | 187.6 |
| `click`（`post_action_wait:"none"`） | 198.5 | 235.4 | 209.3 | 192.1 |

- 空跑基线：只读轻量工具 `get_screen_size` CLI 往返 58.1ms → **每次 `cua-driver call` 起子进程 + socket 往返的spawn 基线约 50–58ms**。
- 推得：`click` 208ms ≈ spawn ~50 + daemon 投递/AX ~150；`get_window_state` 96ms ≈ spawn ~50 + AX 树/PNG 编码 ~46。

### 2.2 整屏抓帧测量（虚拟屏 1440×900，N=12，ms）

| 路径 | p50 | p90 | mean | min |
|---|---:|---:|---:|---:|
| 完整路径：每帧重枚举 `SCShareableContent` + SCK grab | 124.1 | 136.5 | 128.8 | 116.3 |
| 仅 `SCScreenshotManager.captureImage`（复用缓存 content） | 50.9 | 54.8 | 51.9 | 45.2 |

- 拆分：内容枚举 ~73ms/帧，抓帧 ~51ms/帧。
- 实测面板帧间隔日志约 193–201ms/帧（接管态目标 1/12≈83ms，被单帧 124ms + 并发拖到 ~200ms）。

### 2.3 四段归位（cua 为主；native 对照段 1/2）

| 段 | 定义 | cua 实测 / 推导 | native 对照 |
|---|---|---|---|
| ① 面板 mouseDown → 发起动作（本地映射） | panel px → local/global 纯算术 | <1ms（本地无 RPC、无抓帧） | <1ms |
| ② 发起 → cua-driver 返回（RPC） | 缓存命中：click RPC **208.4ms**（none 198.5）；缓存未命中：+ list_windows 35.9 + get_window_state 95.8 = **+131.7ms** | native post CGEvent **14.6ms**（trace 单样本），无 daemon RPC |
| ③ cua 返回 → 下一帧到面板 | 等下一帧周期；单帧 full capture 124.1ms，实测帧间隔 ~200ms | 同左（帧渲染与后端无关） |
| ④ 端到端：点击 → 面板可见变化 | ① + ② + ③ | 组件推导：缓存命中 ≈ 210–330ms；未命中 ≈ 340–470ms。**未做满 ≥10 次干净 E2E 采样**（卡点见末节） | native 端到端受同一帧周期约束 |

### 2.4 点击计数完整性（防双发）
- cua 像素路径：24 次 `click` → 靶窗 label `按钮被点了 24 次`，**一一对应，无重复触发**。
- native 路径本 pass 仅 1 次路由到面板（其余被遮挡漏接），该次落点偏离按钮，label 未增；未观察到双发。

## 三、三处可疑设计逐条验证

### ① 同步等回读（传言：每次 click 等 effect 回读 ~0.6s）——**基本证伪，是误归因**
- `click` 回执把 `post_action_wait` 从默认改 `none`，p50 只省 **~10ms**（208.4→198.5）；schema 明示 click「除列表选中外无回读」。
- 208ms 的构成是 spawn ~50 + daemon 投递 ~150，**不是在等一次 effect 回读**。
- 观察/校验快照是 policy 状态机 `observe/verify` 阶段另起的一帧，不在 click 调用内。
- 注：即便改「发出去就返回 + 异步回填」，也消不掉 ~150ms 的 daemon 投递本身；红线不变——异步回读失败必须在 UI 上标「这一下没生效」，不许吞失败。

### ② 每次重抓整屏——**属实，是面板侧主要开销**
- `DisplayCapture.image` 每帧：重枚举 `SCShareableContent` + 整块 1440×900 SCK grab，**之后才本地按窗裁剪**；不是只抓取景矩形。
- 单帧 124.1ms（枚举 ~73 + grab ~51），实测帧间隔 ~200ms。
- 改法方向（本次未实现）：content 枚举跨帧复用；抓帧改为窗口级 `SCContentFilter(window:)` 或只取取景矩形。仅去掉每帧重枚举，单帧 124→~51ms（**省 ~73ms/帧**），段③、段④直接受益。

### ③ 每步重算窗口（list_windows + get_window_state 70–200ms/次）——**属实，但已有 100ms 软缓存**
- 未命中一次 = 35.9 + 95.8 = **131.7ms**，在 `cuaRefreshContext` 内、click 之前扣在主链路。
- 现有缓存 100ms；`get_window_state` 已返回 `ui_tree_revision`，可改为按 `pid + window_id` 缓存快照、仅 revision 变了才重取。
- 重复点击 100ms 内命中缓存时，该预备开销已为 0；命中率提升后段②去掉这 132ms 预备。

## 四、一句话结论：慢在哪、改哪一处掉多少

- **慢主要不在 cua 投递本身**（click ~200ms，其中 spawn ~50 + 投递 ~150）；**大头在我们面板渲染侧**：每帧整屏重枚举 + 整屏 grab（124ms/帧、帧间隔 ~200ms），以及窗口快照未命中时的 ~132ms 预备。
- 收益排序：
  1. **② 抓帧**：复用 content 枚举 / 窗口级抓帧，单帧 **124→~51ms（省 ~73ms/帧）**，段③④ 直接降，这是最大头。
  2. **③ 窗口快照按 revision 缓存**：未命中省 **~132ms/首次**，重复点击保持 0。
  3. **spawn 基线**：把每 call 起一次 `cua-driver` 子进程换成常驻 socket 客户端，省 ~50ms/次 RPC（list/state/click 都吃得到）。
  4. **① post_action_wait=none** 仅省 ~10ms，杯水车薪；异步回填只解阻塞、不降投递耗时，失败必须 UI 标注。

## 五、未完成与卡点（照实交）
- 段③/段④ 未做满 ≥10 次干净面板 E2E 采样：面板常被本机 Electron（造梦 AI 控制台）遮挡，整屏抓图按帧裁常裁到遮挡层；native 回灌 post 到面板帧外后，被全局鼠标监听判为「外部点击」自动退出接管，截图赶在退出前抓不到。此为既有行为，本轮未改。
- 任务 A 的浏览器未注册/搬入 CUTarget 所在虚拟屏：隔离 Chromium 起在会话层，结果页截图已取证；虚拟屏整屏本 pass 挂的是 CUTarget 靶窗。
- 未触碰：坞外观、策略层、T1 文档；用户 Chrome 进程未动；CuaDriver daemon 49296/49297 未停。
