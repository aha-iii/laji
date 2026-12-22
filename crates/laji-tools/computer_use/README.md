# Laji 内置桌面操作（macOS 和 Windows）

[桌面会话架构、结果契约与性能验收](../../../docs/internal/computer-use/desktop-session-v2.md)

两端默认使用 `builtin:computer_use`。Rust 工具负责审批类别、参数、任务取消、结果和图像预算。macOS 使用常驻 Swift 助手 `laji-cu`，Windows 使用[内置 UI Automation 驱动](#windows-内置驱动)。下面的性能表和 Swift 操作说明仅适用于 macOS。

## 它和另外两套东西的关系

| | 豆包的 `gcu` | Laji 的 `pet-hands` 插件 | 本实现 |
|---|---|---|---|
| 底层 | 应用内 JS 沙箱 + 宿主桥 | `cua-driver`（外部二进制，走 UIA/AX） | 直接调 macOS AX + CGEvent |
| 能碰什么 | 主要是自家 Electron 应用的 DOM/对象 | 任何应用（控件树 + 输入） | 任何应用（控件树 + 输入） |
| 一次读屏 | 毫秒级（内存里） | 1–1.5 s（驱动子进程 + UIA 走查） | **16–50 ms** |
| 一次点击 | 毫秒级 | 1.0–2.3 s | **3 ms**（AXPress） |
| 部署 | 内置 | 需装 cua-driver，Windows 按需选择 | 随 app 打包，零外部依赖 |
| 应用内结构 | 有（能读 DOM/变量） | 无 | 无（只有无障碍树） |

这三者不冲突：`gcu` 那种「应用内视角」需要被操作的应用自己配合（暴露桥/DOM），
`pet-hands` 靠一个通用驱动覆盖 Windows 和 macOS。Windows 内置驱动的实际延迟需在 Windows 独立测量。

## 链路

```
模型 ──builtin:computer_use──► ComputerUseTool (Rust)
                                 │  JSONL over stdin/stdout（常驻，一问一答）
                                 ▼
                              laji-cu (Swift)
                                 ├─ AXUIElement        读控件树、AXPress、设值
                                 ├─ CGEvent            打字、组合键、坐标点击、滚动
                                 └─ screencapture      窗口截图落盘
```

## 工具接口

一个工具、六个 op。参数是模型的 arguments JSON，`op` 必填。

| op | 作用 | 关键参数 |
|---|---|---|
| `status` | 权限自检（辅助功能 / 屏幕录制） | — |
| `list_apps` | 在跑的应用（已过滤 helper/WebKit 噪音） | — |
| `get_app` | 一个应用的窗口列表（标题、尺寸、坐标） | `app` |
| `read` | 读窗口控件树，返回带编号的行 | `app`、`window`、`max_chars` |
| `write` | 点击 / 双击 / 右键 / 坐标点 / 打字 / 按键 / 设值 / 滚动 / 前台 | `action` + `index` 或 `name` |
| `screenshot` | 截窗口存 PNG，只回路径 | `app`、`window` |

`app` 三种写法都认：bundle id（`com.google.Chrome`）、名字（`Google Chrome` / `访达`）、pid。

`read` 的输出就是模型要照着念的东西：

```
# Google Chrome — 「Sign in - Google Accounts」 · 快照 s<实例标识>-1 · 56 行 / 122 节点
[0] Window "Sign in - Google Accounts - Google Chrome"
[2] Button "返回"
[4] Button "重新加载"
[6] TextField "地址和搜索栏"  value="accounts.google.com/…"
[11] WebArea "Sign in - Google Accounts"
[15] TextField "Email or phone"
```

使用最新一次 read 返回的 snapshot 原值和 index=4 定位。也可在同一快照内按唯一名称查找。快照 ID 不透明，重启后重新获取。

## 三个不显然的设计

1. **助手常驻。** 每次动作冷启动一个进程要 ~10 ms（比想象便宜），但 `AXUIElement` 的快照和元素句柄在
   进程退出时全作废——读一次、点一次就得重扫一遍树。常驻之后「读 → 点」是同一份快照，点击 3 ms 完成。
2. **编号绑定快照，而不是绑定名字。** `read` 把每个 `AXUIElement` 存在服务端，编号只是下标；
   `write` 直接拿那个元素去 AXPress，不重新按名字扫。名字会重名（三个「关闭」），下标不会；
   过期快照返回 stale_control。遇到 E_OFFSCREEN 应先滚到可视区域并重新读取，禁止沿用旧编号。
   快照还按 pid 隔离：用户一边点 Finder、模型一边操作 Chrome，不会串。
3. **文本优先，截图兜底。** 同一窗口控件树 2.8k 字符 vs 截图 1.7k token。截图只在 Canvas / 游戏 /
   自绘界面（树是空壳）时用，并且一律落盘回路径，不内联 base64。

## 实测（2026-12，macOS 27.2.1，Apple Silicon）

| 项 | 数字 |
|---|---|
| `laji-cu` 冷启动到回第一句 | 10 ms |
| `list_apps` | 9 ms（之后 <1 ms，NSWorkspace 有缓存） |
| `read` Chrome 主窗口（122 节点 → 56 行） | 50 / 23 / 17 / 16 ms |
| 同窗口文本体积 | 2 799 字符 |
| `click index=4`（AXPress） | 3 ms |
| `type` 写进 TextEdit 并回读 | 校验通过，文件落盘内容一致 |
| `key cmd+n` / `cmd+w`（Finder） | 窗口数 3 → 4 → 3，校验通过 |

## 权限（只能用户自己点）

- **辅助功能**：`status` 里 `ax_trusted=false` 时，打开 系统设置 → 隐私与安全性 → 辅助功能，
  勾上运行 Laji 的进程（开发态是终端 / iTerm，打包后是 Laji）。
- **屏幕录制**：只影响 `screenshot`，控件树不受影响。

## 怎么跑

```sh
# 1. 编译助手（只有 macOS 有；产物是 crates/laji-tools/bin/laji-cu）
bash scripts/build-computer-use-helper.sh

# 2. 不起整个 Laji，直接试
cargo run -p laji-tools --example cu_smoke -- '{"op":"status"}'
cargo run -p laji-tools --example cu_smoke -- '{"op":"read","app":"访达"}'
cargo run -p laji-tools --example cu_smoke -- \
  '{"op":"read","app":"Google Chrome"}' \
  '{"op":"write","app":"Google Chrome","action":"click","index":4}'

# 3. 单测
cargo test -p laji-tools computer_use
```

助手查找顺序：`LAJI_CU_HELPER` → 可执行文件同级的 `laji-cu` / `../Resources/laji-cu` → 仓库里的
`crates/laji-tools/bin/laji-cu`。打包时 `electron-builder.yml` 的 mac `extraResources` 会把它放到
`Contents/Resources/laji-cu`，所以**打包前必须先跑一次编译脚本**。

## 人接管保护与指示器（2026-12 加）

豆包那条「你正在操作，豆包已暂停」不是一个进度条，是**抢占保护**：系统级输入监听 + 暂停状态机。
laji-cu 现在是同样的三层，全在驱动进程里，不依赖 Electron 主进程——所以 Laji 窗口关掉、
缩在后台，菜单栏和浮层照样在。

**1. 监听（`InputGate`）**
`CGEvent.tapCreate` 装在 `.cgSessionEventTap` 上，`.listenOnly`，跑在自己的 runloop 线程。
鼠标移动 / 按下 / 抬起 / 拖动 / 滚轮 / 按键 / 修饰键，任何一样人做的动作都会把状态切到暂停。
合成事件靠 `eventSourceUserData = 0x4C414A49`（“LAJI”）盖章区分——不盖章的话自己点一下
就把自己判成「人接管」，点一次停一次。

两个阈值是实测调出来的，不是拍的：

| 现象 | 处理 |
|---|---|
| 屏幕空转时每秒几十个 0~1px 的 `mouseMoved`（HID 层一直在吐） | 单帧位移小于 2px 不算人，否则没人碰也会「一直暂停」 |
| 我们挪光标带出来的连串事件 | 每次 `write` 前后开 0.6s 静默窗 |
| 点「继续」那一下本身也是一串人事件 | 放行后再静默 1.2s，不然刚恢复 20ms 又被自己按回去 |
| 非激活面板里的 `NSButton` 第一下点击被吞 | 自绘 `HitView` + `acceptsFirstMouse` + 全局 mouseDown 兜底 |

**2. 拦截**
暂停期间 `write` 直接回 `user_took_over`，一个事件都不发：

```
user_took_over：你正在操作这台电脑，laji-cu 已暂停，这一次没有点。等你点了浮层上的「继续」…
```

要硬推就 `write ...,"force":true`。`{"op":"resume"}` 或点 UI 都能清掉暂停；`status` 里有
`paused` / `human_idle_ms` / `input_tap` 三个字段，模型据此决定是等还是问。

**开关（2026-12 加）**：抢占保护默认**关**——人和 agent 各干各的，你动鼠标不会打断 agent 的
`write`。要恢复「人一动就暂停」的老行为，三处任选其一：

- `~/.laji/cu.json` 写 `"pause_on_human": true`；
- 环境变量 `LAJI_CU_PAUSE_ON_HUMAN=1`（优先级高于文件）；
- 菜单栏 Laji 监视器 → 勾「人操作时暂停」（即时生效并落盘）。

当前值看 `status.pause_on_human`。开关开着时人停手 4 秒自动恢复；改回关会让已经挂着的暂停立刻解除。

**3. 指示器（`Indicator`）**
`NSApplication` 以 `.accessory` 起（菜单栏常驻，不进 Dock），`NSStatusItem` 显示 `Laji` /
`Laji 已暂停`；`NSPanel`（`.borderless` + `.nonactivatingPanel` + `level = .statusBar`，
`canJoinAllSpaces` + `fullScreenAuxiliary`）在屏幕上沿居中浮着：

一条浅色小药丸（白底、36pt 高、左侧一个蓝色「L」色块），宽度按文字实测，不写死：

- 平时：`Laji 正在操作 <App>`，3 秒自动收，不挡人；
- 暂停：`你正在操作，Laji 已暂停` + 蓝色「继续」，一直留着直到点掉。

第一版是深色块 + 系统 `NSButton`，两个毛病都出在「非激活面板」上：`NSButton` 在非 key 的
panel 里第一下点击会被吞（看起来就是**点了没反应**），而且深色半透明块和背后的窗口糊在一起很难看。
现在的做法：

- 按钮换成自绘的 `HitView`，重写 `acceptsFirstMouse -> true`，直接吃 `mouseDown`；
- 再挂一个 `addGlobalMonitorForEvents(.leftMouseDown)` 兜底：只要按下的位置落在「继续」的
  屏幕矩形里就恢复——万一点击还是被谁吞了，这条路仍然通；
- 面板改成近乎不透明的白底、按内容算宽度（`sizeToFit` 拿 label 自己的字体宽度，中文回退字体
  比手搓的宽，第一版就是因为这个把字截成了省略号）。

关掉 UI 用 `LAJI_CU_UI=0`（CI / 无人值守时行为退回纯驱动，暂停判定照旧生效）。

调试时可以直接验：`/tmp/humanmove` 那种不带章的 `mouseMoved` 打进去，`status.paused` 立刻变
`true`，紧接着的 `write` 返回 `user_took_over`；点浮层「继续」后回到 `false`。

## 操作预览小窗（2026-12 加）

豆包干活时屏幕右下角浮一个它在看的画面，一眼能看出它点到哪、点错没有。laji-cu 补的是这一半：
模型有 `screenshot` 看，人也有个窗口看。

- 触发：第一次 `write` / `screenshot` 出现，`attach(pid:)` 认主窗口，之后每 0.7s 抓一帧；
  6 秒没有新动作自动收，**暂停期间一直留着**（人要接手时得有个参照）。
- 位置：主屏 `visibleFrame` 右下角内缩 16pt，`level = .floating`、`canJoinAllSpaces`，
  可以拖着走；高度按抓到的画面比例算，首帧到了才定高，避免 16:9 以外的窗口留黑边。
- 大小：常态 340 宽，暂停时缩到 196（用户自己拖过就不再缩），标题栏 `⤢` 一键放到 720 宽、
  再按回 340；放大时窗口往左让，不会把半边挤出屏幕。
- 关闭：右上角 `×` 是自绘 `HitView`，关掉后**本次会话不再弹**（`suppressed`），
  驱动重启才恢复；整个功能用 `LAJI_CU_PREVIEW=0` 关死。

**踩过的三个坑**（都跟「自己画的非激活面板」有关）：

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `⤢` / `×` 点下去没反应 | 按钮上盖了一层 `NSTextField` 标签，命中落在标签上 | `HitView.hitTest` 整块归自己 |
| 点一下就停、小窗还缩回 196 | 指针移过来时途经窗外的点已被判成人接管 | 落在自家 `hitRect` 上的 `mouseDown` 撤销这次暂停 |
| 放大后画面缩在左上角、右下全是黑 | SCK 给的 `width/height` 比窗口大，画面不拉伸、留黑边 | 按 `win.frame` 的两倍给尺寸 + `scalesToFit` |

**取帧为什么是 ScreenCaptureKit**：`CGWindowListCreateImage` 在 macOS 27 SDK 里被标成
`unavailable in macOS: Please use ScreenCaptureKit instead`，编译就过不去。改用
`SCScreenshotManager.captureImage(contentFilter:configuration:)`（异步，`SCContentFilter(desktopIndependentWindow:)`），
按 2x 抓再缩到 340 宽，单帧约 0.6s 一轮，够当预览、又不至于占满 CPU。

三个踩过的坑：

| 坑 | 现象 | 处理 |
|---|---|---|
| Electron 每个 pid 都挂一堆 1920×30 的壳窗口 | 抓出来是黑条 / 30px 高的条 | 按面积挑主窗口（`>400×300` 取最大），`screenshot` 的 `-l` 窗口号也一起修了 |
| 系统截图缺少控制条或小窗 | 浮窗被排除 | 默认允许截图和录屏包含两者，可设 `LAJI_CU_PREVIEW_SHARE=0` 请求隐藏 |
| 预览全黑或没有首帧 | 实时流无有效内容 | 打开预览时每秒最多补抓一次同一 PID 和窗口 ID，失败时显示提示 |

模型截图与预览只抓目标窗口。分享系统截图前请检查预览内容。
`LAJI_CU_PREVIEW_SAVE=/tmp/frame.png` 把每帧原图落盘，方便对着看抓得对不对。

人一动手，小窗**自己缩到 196 宽**（不是消失，标题变「Laji 待命中」），点「继续」后长回 340。
尺寸切换由每帧的 `syncCompact()` 对账，不靠回调——暂停这件事可能发生在回调没接上的时刻，
只靠事件驱动会出现「状态对了但窗口没缩」这种不一致。

## 两件事能不能同时干（2026-12 实测）

结论先说：**系统只有一个光标，但 AX 这条路根本不用那颗光标——所以两边可以同时动手，不用排队。**

| 通道 | 挪光标 | 需要目标在最前 | 用户动手时能否继续 | 实测 |
|---|---|---|---|---|
| `click index=` / `click name=`（AXPress） | 否 | 否 | **能**（目标不是用户前台应用时） | ✅ Chrome 后台按下「关闭」，弹层消失，光标没动 |
| `click_at via=ax`（坐标 → AX 命中 → AXPress） | 否 | **否** | **能** | ✅ 前台 Finder、靶 App 在后台，按坐标点中 `CLICK ME`，日志立刻 `buttonPressed`，光标 806,778 → 806,778 一动不动 |
| `click_at via=cursor`（合成事件） | 是 | 是 | 否 | ✅ 一直可用，但要停手 |
| `CGEventPostToPid` 直接投递给进程 | 否 | 否 | — | ❌ Chromium 不吃，造梦/Chrome 前后台都无反应 |

所以「Laji 在后台接着干、我在前台干我的」成立的前提是**目标应用暴露了无障碍**：
`read` 拿到带编号的控件，再用 `index=` 按下；或者给坐标 + `via=ax` 让它自己去命中。
Electron 关着无障碍（空壳树）就没这条路，只能截图 + 坐标走 `via=cursor`，那就得排队。

**2026-12 修的一个关键点**：`click_at via=ax` 以前用 `AXUIElementCreateSystemWide()` 做坐标命中，
系统级的命中只会落在最上层窗口，所以后台窗口永远命不中、只能等窗口到最前。
改成先用 `AXUIElementCreateApplication(pid)`（这个应用自己的元素树）去问这个坐标上是哪个元素，
后台窗口照样能问出来，命中后 `AXPress` 就能按下去——光标、焦点、前台应用一个都不动。
另外 `write` 现在可以直接给 `pid`，不必先让 `NSWorkspace` 认得它（命令行拉起的小工具、测试靶都行）。

### 暂停的收尾（2026-12 修）

暂停是「人一动就停手」的挂起状态，早先只有人工点「继续」才会解，于是屏幕顶部会一直挂着
「你正在操作，Laji 已暂停」——明明一个动作都没有，看上去像卡住了。现在两条规则：

| 场景 | 现在怎么表现 |
|---|---|
| 停手超过 4 秒 | 自动恢复（`paused` 由 true 转 false），浮层自己收掉 |
| 最近 10 秒没有任何 laji 动作 | 手碰鼠标也不弹提示，安静待着 |
| 刚干完活（10 秒内）你又动手 | 弹提示；停手 4 秒后自动消失 |

验证方式：把阈值临时压到 0.3s 反复测，`paused` 在 idle≈690ms 时翻 false；改回 4s 后截屏确认
顶部干净、无残留浮层。

暂停保护的判定因此多了两条例外：`paused` 时，若动作是按元素（`index`/`name`）且目标应用
不是当前前台应用，就放行；AX 失败也**不会**退化成抢光标的坐标点击。
另一条更彻底：**目标应用在影子桌面里就不拦**——窗口不在用户屏幕上，点错也伤不到他，
这时"人一动就停"只是白停。`shadow` 态下浮层也不再说"已暂停"，改说「你继续用，影子桌面里照常干」。

## 影子桌面（2026-12 加）

预览小窗解决「看得见」，但它是**镜子**：里面就是用户那块屏，光标移一下画面跟着动。
豆包那套也一样——它点的是真屏幕、真光标，所以人一碰就得暂停。用户的话是
「小窗不该是我大窗的镜像，两边应该互不影响」。要满足这个，得让 Laji 真的在**另一台电脑**上干活。

做法：用私有类 `CGVirtualDisplay` 在系统里长出一块**用户看不见的虚拟屏**（1440×900，
`bounds = (-1440, 0, 1440, 900)`，挂在主屏左边），把目标应用的窗口按 pid 搬过去，
此后它不在用户的屏幕坐标系里；Laji 在那块屏上操作，小窗只播那一块。

```bash
# 搬进去（会先记下原位置）
{"id":1,"op":"shadow","action":"on","app":"TextEdit"}
# → {"shadow":true,"pid":23277,"display":64,"bounds":[-1440,0,1440,900],"restore_to":[620,260,603,505]}

# 在里面打字：自动改走 postToPid，不抢焦点
{"id":2,"op":"write","app":"TextEdit","action":"type","text":"..."}
# → {"action":"type","via":"pid","typed":114}

# 搬回去
{"id":3,"op":"shadow","action":"off","app":"TextEdit"}
# → {"shadow":false,"restored_to":[620,260,603,505]}
```

工具面上就是 `op=shadow`（`action = on / off / off_all / status`），模型不用知道底下有虚拟屏，
`render_shadow` 会告诉它「现在可以 read/write，按 index 或 name 点，干完记得 off」。

**为什么单独写一份 ObjC**：`CGVirtualDisplay` 这套类没进 SDK 头文件，Swift 里用运行时反射
（`NSClassFromString` + `alloc` + metatype 传参）实测**段错误**——`alloc` 拿不到、类对象
传到 C 签名上就崩。落到 `shadow.m` 里自 `@interface` 声明一遍，`clang -fobjc-arc -c` 编成
`.o` 再和 `helper.swift` 一起 `swiftc -import-objc-header` 链进去就稳了。

实测（macOS 27.2.1 / Apple Silicon，全部真机）：

| 断言 | 结果 |
|---|---|
| 虚拟屏能造出来 | ✅ 系统显示器数量 1→2，进程退出自动撤屏，不改用户显示器排列 |
| 窗口搬进去后用户屏幕上真的没有 | ✅ AX 与窗口服务器都报 `(-1420, 40)`，主屏那块区域是桌面 |
| 小窗照样能播 | ✅ 小窗显示的是那块看不见的屏上的窗口，用户屏幕上什么都没有 |
| 里面的键盘操作不抢焦点 | ✅ 整段英文进窗口，前台仍是别的应用，光标没动 |
| 搬回去位置不丢 | ✅ `restore_to` ↔ `restored_to` 一致，尺寸也还原 |
| `kill -9` 不留孤儿窗口 | ✅ 虚拟屏一撤，系统自己把窗口收回来；再有状态文件第二层兜底 |
| `SIGTERM` 优雅清理 | ✅ 先搬窗口再退，进程真的退（早期版本会吞掉信号赖着） |

五个踩过的坑，都是真机撞出来的：

| 坑 | 现象 | 处理 |
|---|---|---|
| 造屏要**先记原位** | 虚拟屏一上线，macOS 会按「上次在这块屏上的窗口」把 frame 搬回来，此刻读到的已经是 `(-1420,40)`，拿它当原位置窗口就永远回不来 | `laji_shadow_frame()` 在 `create()` 之前读，再 `move_in()` |
| `signal()` 里跑 Swift | SIGTERM 被吞掉、进程不退、窗口留在负坐标 | 改 `DispatchSourceSignal` + `signal(sig, SIG_IGN)` |
| 同名应用有多个实例 | TextEdit 开着两个进程，`findApp` 挑到没窗口的那个空壳，报「读不到窗口位置」 | 按 bundleId / 名字把所有实例挨个试，返回真正有窗口的 pid |
| `NSScreen.main` 变了 | 小窗被摆到那块看不见的屏上，用户眼前什么都没有 | 主屏取 `NSScreen.screens.first { $0.number != shadowDisplayID }` |
| 先挪窗再缩窗 | 窗口先被裁一半再缩小 | 先缩到能装下（`bounds − 40/80`），再挪 |

**边界（重要）**：影子桌面只解决「空间独立」，不解决「应用能不能被点」。搬进去的窗口
照样要靠 AX 才好操作——原生应用（TextEdit / 备忘录 / 访达）按 `index`/`name` 点完全没问题；
Electron 空壳（造梦这类没开无障碍的）搬进去能看不能点，只能截图 + 坐标，那就又回到抢光标。

## CDP 通道：空壳 Electron 也能按 DOM 点（2026-12 加）

影子桌面解决了「在哪操作」，动手还得有「怎么点」。原生应用有 AX，Electron 关着无障碍就是一层空壳——
造梦 AI 实测 `read` 只回 12 个节点、5 行，按钮全无名；`click_at` 坐标点又要窗口在最前、还要抢光标。
Chromium 内核每个进程本来就带 DevTools 协议，走它读 DOM 就绕开了整个问题。

```bash
# 1. 看有没有端口（已经带 --remote-debugging-port 启动的才有）
{"op":"cdp","action":"status","app":"Zaomeng AI"}
# → {"enabled":true,"port":62563,"targets":1,"title":"Zaomeng AI","electron":true}

# 2. 没有就重启一次（会关掉它现在的窗口，所以要跟用户说）
{"op":"cdp","action":"enable","app":"Zaomeng AI"}
# → {"enabled":true,"port":63111,"restarted":true}

# 3. 读 DOM：给的是带编号的行，和 AX 的 read 同一个手感
{"op":"cdp","action":"read","app":"Zaomeng AI"}
# [0] button "收起侧栏"
# [1] button "创作"
# ...
# [15] textfield "创作描述"

# 4. 按编号点 / 填值（都不碰光标、不抢焦点、不管窗口在不在最前）
{"op":"cdp","action":"click","app":"Zaomeng AI","index":5}
{"op":"cdp","action":"type","app":"Zaomeng AI","index":15,"text":"..."}
{"op":"cdp","action":"key","app":"Zaomeng AI","key":"cmd+enter"}
{"op":"cdp","action":"eval","app":"Zaomeng AI","text":"document.title"}
```

同一个应用两种读法的差距（造梦 AI，真机同一次会话）：

| | AX `read` | CDP `read` |
|---|---|---|
| 节点数 | 12 | 28 |
| 能看懂的行 | 5（`Button` 无名 ×3） | 28（「创作」「资产和主体」「发送 (Enter)」…） |
| 能不能点准 | 只能按无名按钮的顺序猜 | 按名字/编号直接命中 |
| 要不要窗口在最前 | 要（`via=cursor`） | 不要 |
| 要不要挪光标 | 要（`via=cursor`） | 不要（`index`/`name`/`via=ax` 都不用） |

**实现上没引第三方库**：手写了一个够用的 WebSocket 客户端（`socket` + 握手 + 帧，含 mask、
分片拼接、ping 跳过），一条连接只发一条 `Runtime.evaluate` 就关，省掉长连接状态机。
HTTP 那半（`/json/list`）同样手写。端口发现三条路：命令行里的 `--remote-debugging-port=N`、
`=0` 时读 `<userDataDir>/DevToolsActivePort`（第一行端口第二行 ws 路径）、再按 app 名猜 userData 目录。

四个坑：

| 坑 | 现象 | 处理 |
|---|---|---|
| Swift 顶层语句只许在 `main.swift` | 加第二个源文件就报 `expressions are not allowed at the top level` | 入口拆成 `main.swift`，`helper.swift` / `cdp.swift` 当库 |
| 一次 `recv` 可能连正文一起回来 | 读到 head 后再读 Content-Length 会一直等到超时，`/json/list` 永远是空 | `RawSocket` 加 `pending` 缓冲，多出来的字节留给下一次 `read` |
| 已运行的实例开不了 CDP | 热开端口不存在，`enabled:false` | `action=enable` 重启一次（`--remote-debugging-port=0` + 等端口文件刷新），并明确告诉用户会关窗口 |
| 在用户正在用的应用里点 | 会替他点了一下 | `paused` 且目标是前台应用时照样返回 `user_took_over`；只读动作（status/read）不受限 |

**和影子桌面叠起来就是完整闭环**：`shadow on` 把窗口搬到看不见的屏 → `cdp read/click/type` 在里面点
和填 → 预览小窗照常播 → `shadow off` 搬回来。全程用户的光标没动、焦点没换、屏幕上那块地方始终是桌面。

## 边界

- **拿不到应用内结构。** Electron 应用如果没开无障碍，整棵树可能只有一层 `Group`；这时只能截图 +
  坐标点。Chrome 的网页内容需要它自己把 accessibility 打开（多读几次会唤醒）。
- **没有沙箱。** `write` 点下去就是真点击。安全靠两件事：`ToolKind::Execute` 走宿主审批链，
  以及配套技能里的「不可逆动作先问」。
- **人和 agent 抢鼠标。** 现在有了接管保护：人一动就暂停，`write` 返回 `user_took_over`，
  不会在光标被抢走时点到别处（这条之前是实测踩过的：两次调用之间光标从 (414,188) 跳到 (1261,14)）。
  代价是 `force:true` 仍然会打架——那是给「我知道你在动，但我必须点完」的场景留的口子。
- **接管判定不区分应用。** 用户在别的窗口打字，正在被驱动的窗口也会暂停。宁可多停，
  不可点错；要按应用区分得再加一层前台窗口比对。
- **不做跨屏拖拽、录制宏、光标主题**这类驱动层功能；需要就自己扩 `helper.swift`。
- macOS 和 Windows 都注册内置工具。Windows 仅向前台窗口发送输入。
## Chrome 本地连续操作与计时

开发版从 apps/laji-agent 运行 `npm run dev` 时检查 macOS 驱动源码。仅在产物缺失或过期时重新编译并原子替换。显式指定 LAJI_CU_HELPER 时沿用指定文件。已经启动的引擎和驱动不会被强制终止。Rust 工具定义变化需先构建引擎并重新启动开发进程。

两种操作都要求前台 Google Chrome。用户指定后台执行时不要使用它们。每个请求仍走 write 的授权和任务检查。驱动监测到用户输入、窗口切换、暂停或停止时中断。已发送的输入不会回滚，中断后重新读取状态，不能自动重放。

- 打开网址用 `{"op":"write","action":"navigate","app":"Google Chrome","text":"https://example.org/"}`。只接受完整 HTTP(S) 地址。定位地址栏后输入，核对焦点及完整值后发主键盘 Return。Rust 默认附带最多 2400 字符的控件树摘要。标题改变不代表页面加载完成。
- 在用户授权浏览的长页面用 `{"op":"write","action":"page_scan","app":"Google Chrome","pages":4}`。要求视觉模型、窗口流和屏幕录制权限。第一个样本用于比较，最多向下翻四屏，只返回有变化的后续画面。多屏按行排列。动画也会造成差异，不能据此确定已翻到底。拼图不能用作坐标点击依据。
- 用 `python3 scripts/computer-use-latency.py` 查看最近一次桌面任务，或追加 run ID 指定任务。首动作延迟从首次 run 事件计起，gap 是上一个桌面操作结束到本次开始之间的时间，含模型推理、调度、审批及其他工具耗时。并发时工具耗时之和不能视为独占时间。仅输出时间、动作名和结果，不记录页面正文。

对照测试使用相同模型和权限设置，分别运行冷启动和已有窗口流两种场景。记录首动作时间、工具间隔、导航回读结果、最后一个字符到回车的间隔及翻页次数。另在第 2 屏暂停、切换窗口和停止，核对没有剩余按键投递。用 `--self-test control` 检查本地控制和画面处理，真机测试另行记录。

## 桌面会话

### 规划和执行

macOS 的 `builtin:computer_use` 提供 `sequence`。一次提交同一前台窗口的 1–8 个可预知步骤，驱动在执行前校验整个计划，执行中逐步上报进度。模型生成参数期间不派发输入。异常、用户接管、窗口变化和中断都会丢弃后续步骤。当前步骤可能已执行一部分，重新观察后再决定下一步。按钮必须使用精确唯一名称。提交、发送、付款、删除及发布不得放进队列，需另行确认。名称本身不能保证按钮的实际副作用，审批时须检查完整计划。

```json
{"op":"sequence","app":"Google Chrome","steps":[{"action":"key","key":"cmd+f"},{"action":"type","text":"示例"}],"observe":true}
```

常用的确定性检查使用 `wait_for` 和控件名称。网址和连续浏览分别走 `navigate` 和 `page_scan`。桌面请求只在识别到明确的操作前缀时精简此前较长的工具结果，移除紧邻旧窗口截图结果的合成媒体消息中的图片。当前轮输入、文件附件和持久化历史保留。

### 短时视觉判断

```json
{"op":"watch","app":"Google Chrome","condition":"页面是否已显示搜索结果列表？"}
```

只在需要视觉验证时使用。macOS 确认前台窗口及录屏权限，在约 1.8 秒内最多向运行时发送 8 张变化帧。模型接收缩小的窗口图片和判断条件，不带历史、工具或记忆。单次观察最多调用两次视觉模型，使用最新样本替换待处理样本。6 秒判读超时，旧帧结果作废。READY、WAIT、BLOCKED 和 UNKNOWN 仅为观察结果，不会触发输入。画面可能包含敏感内容，调用前确认目标窗口适合发送到所选模型服务。

规划优先读取 `desktop-fast`。设置 `desktop-decide` 可为 watch、快速导航核验和 VERIFY 单独指定视觉模型，未设置时沿用桌面规划模型。
未指定规划模型时，手动选择的模型保持不变。Auto 仅从同供应商、端点、请求头和鉴权配置的视觉模型中选择快速候选。按近期非缓存规划样本的实测正文 TTFT 和明确的零推理用量判断，不凭模型名选择。无合格候选时继续用主模型。

run 默认 24 轮，可设置 1 至 200 轮，max_steps 只降低上限。默认 300 秒软预算加独立驱动时限，保留取消。跨应用的 NOTE / EXTRACT 事实在本次调用中保留，可用 TYPE_FACT 原样输入，返回 extracted 和模型统计 samples。结果可能进入本地会话记录，切勿记录凭据。
设置中的 Auto 测速默认关闭。开启后可对同一服务和鉴权配置的视觉候选发出最多三次合成图片请求，可能计费。测得的合格候选供后续任务选择。支持探测的原生助手在规划期间按窗口采样比对，变化后丢弃旧指令。WAIT_FOR 可在本地等控件出现，FILL 仅按唯一标签填写空字段并回读。first_action_ack_ms 是会话开始到首次打开或非聚焦写入得到回执的时间。

规划模型不支持视觉时不开启桌面视觉执行。模型用量标记为 `desktop_observer`。这是变化帧采样和短上下文推理，没有建立常驻视频或语音连接。

### Windows 内置驱动

普通任务、桌宠及明确要求 `computer_use` 的请求默认使用 `builtin:computer_use`。仅当请求以“使用 pet-hands”“用 pet-hands”或“use pet-hands”开头时，本轮选择可选插件。选择后仍受原有 MCP、专家白名单和审批限制。驱动不可用或操作失败时不切换执行端，不重放可能已执行的动作。

`windows-host.ps1` 和 `windows.cs` 在构建时嵌入 Rust 二进制。首次调用由系统 Windows PowerShell 5.1 加载固定的 C# 源码，需要 .NET Framework、UI Automation 和允许 Add-Type 的运行环境。后续请求在同一进程内按 JSONL 处理。模型参数不参与脚本编译。开发版使用 `npm run dev:win`，跳过交叉编译会沿用现有二进制。

- 用 `list_apps` 查进程名或 PID，多个窗口时用 `get_app` 返回的句柄作为 `window`。用 `read` 获取 `snapshot` 和 `index`，或者提供控件的唯一完整名称。写入前需要目标窗口在前台。被系统拒绝聚焦时，请用户切换窗口。
- Chrome 或 Edge 的 `write action=navigate` 仅接受 HTTP(S) 地址。确认地址栏焦点和输入回读后发送 Enter。核对返回的观察结果才能判断页面是否就绪。视觉模型可用 `page_scan` 连续翻 1–4 页。
- `sequence` 预检 1–8 步，支持导航键、短文本、按名点击和等待控件。只排队可逆操作。暂停、停止、用户接管、窗口失效或本轮取消都会中断剩余动作。已发出的单步可能仍会完成，继续后应重新观察。
- 控制条支持预览、暂停、继续和停止。`PrintWindow` 只读取指定窗口，最小化或受保护的窗口可能无法得到有效图像。预览留在本机，`watch` 会把变化帧发送到已配置的视觉模型。没有 macOS 影子桌面、后台键盘、CDP 或整屏捕获能力。
- 在 Windows 运行 `cargo test -p laji-tools --lib computer_use::windows::tests -- --nocapture` 验证驱动启动、会话复用、UIA 测试窗口读取和窗口销毁后的拒绝行为。该测试不向用户应用发送按键。浏览器导航、控制条和接管时延仍需交互桌面验证。

#### Windows 延迟与中断排查

- 临时鼠标移动在静止 1.5 秒后可恢复。执行端最多轮询约 2.5 秒，恢复后重新观察。主动暂停或接管直接结束当前动作队列，等待用户继续。不要重放输入。
- 流式画面的 UI Automation 摘要和 JPEG 编码并行，摘要预算 100 ms。超时只使用当前画面，同时最多有一个摘要任务。此限制不适用于显式 `read`。
- 热启动后的帧、截图和读取请求超时为 6 秒，单步写入 10 秒。首次调用为初始化预留至多 12 秒，批量动作仍使用独立预算。超时会断开驱动，禁止立即重试。模型建流限时 45 秒（覆盖建流重试退避），流内无响应限时 15 秒。
- 日志 `desktop driver request` 记录操作名与驱动耗时，`desktop planning and dispatch` 记录一轮推理和动作合计耗时，两者有重叠。

### Windows 插件适配

只增强已通过本轮工具筛选的 pet-hands 接口，保持原 MCP 名称和 Execute 权限。未安装插件时不注册替代入口。

- `mcp:pet-hands:run_steps` 可传 `{"paced":true,"extra":{"pid":123,"window_id":456},"steps":[{"tool":"press_key","args":{"key":"tab"}}]}`。目标标识从当前窗口查询得到。逐步回传进度，收到取消或错误后停止派发。已经发给驱动的一步可能仍会完成。
- `mcp:pet-hands:screen` 可传 `pid`、`window_id` 和 `condition`，通过原插件读取两张短间隔样本。仅接受插件截图目录中的新图。截图文件由原插件管理。Windows 没有复用 macOS 的原生浮层、事件监听或 ScreenCaptureKit。

### 回归

```sh
crates/laji-tools/bin/laji-cu --self-test control
cargo test -p laji-runtime --lib desktop
cargo test -p laji-tools --lib computer_use::tests
cargo test -p laji-system-prompt --lib
node_modules/.bin/vitest run packages/laji-ui/test/desktop-summary.test.ts
python3 scripts/computer-use-latency.py
```

## macOS 写入回执与文末追加

`ok` 表示驱动请求已处理。使用 `action_state` 区分已派发（dispatched）、已核实（verified）、结果待核对（uncertain）及失败（failed）。未核实的点击或拖动需要观察业务结果，禁止直接重放。sequence 中未核实的点击后需要以 wait_for 核实下一目标再继续。

用户明确要求在已打开的备忘录或文本编辑文稿末尾追加时，先核对文稿身份，再使用以下请求。普通 type 保持当前光标语义。

```json
{"op":"write","app":"com.apple.Notes","action":"type","append":true,"text":"\n追加测试🙂"}
```

目标必须在前台。追加会检查可读正文、UTF-16 字数和零长度选区，定位文末后仅粘贴一次，回读完整结果。无法确定正文或选区时不写入。E_WRITE_UNCERTAIN 后只读复核，不要重发。规划器对应命令为 APPEND。
