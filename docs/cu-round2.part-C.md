# cu-round2 · Part-C：CDP 两个 P1 缺陷修复真机回归

> 范围：macOS「操作电脑」驱动 `laji-cu` 的 CDP 通道，只改 `crates/laji-tools/computer_use/cdp.swift`。
> 缺陷：**F1** `eval` 结构化返回失真（对象/数组被 ObjC description 字符串化，`true→1`、`null→"<null>"`）；**F2** `key` 只在页面里 `dispatchEvent` 合成键盘事件（`isTrusted=false`），`return` 不提交表单、`cmd+a` 不产生选区。
> 方式：副本 `/tmp/cu-r2/C` 内编译与验收，只把编译通过、真机验证过的 `cdp.swift` 拷回仓库；`helper.swift` / `main.swift` / `shadow.*` / `scripts/` / 既有报告均未改动。

## 0. 环境与口径

| 项 | 值 |
| --- | --- |
| 被测二进制 | `/tmp/cu-r2/C/laji-cu`，由副本 `src/*.swift` 编译（`swiftc -O -swift-version 5 -import-objc-header src/shadow.h`） |
| 浏览器 | 自起 Chrome `158.0.8127.108`，独立 `--user-data-dir=/tmp/cu-cdp-C2/profile`，**仅用端口 9411**；未触碰用户 Chrome(3466) / Electron(9333)。窗口放离屏 `--window-position=-3000,200 --window-size=1200,800`，不上主屏；实测离屏窗口照常渲染、CDP 照常操作 DOM |
| 测试页 | `/tmp/cu-cdp-C2/page.html`：`button#go`（点击改 `#out`）、`input#kb`(值 `hello-kb`)、`input#inp`、`textarea#ta`、`div#ce[contenteditable]`、`form#f`（`submit` 监听里 `window.__submit++` 并 `preventDefault()`） |
| 驱动实例 | 独占 FIFO `/tmp/cu-in-C2`、日志 `/tmp/cu-C2-out.log`，`LAJI_CU_UI=0`；请求经 `/tmp/cu-targets/cu.sh` 回包并计时 |
| 判定 | 每条用例留「用例 / 请求 / 返回 / 证据 / 结论」；默认动作必须落到可观测行为（提交计数、选区长度、焦点 id），不以「事件发出去了」为准 |

## 1. 结论摘要

**F1 全绿；F2 原生通道已替换到位，字符 / 退格 / 方向键 / Tab 走 CDP 原生默认动作，Enter 提交与 ⌘A 全选在 macOS 注入限制下补了渲染器侧等价动作，观测结果成立。**

- F1：对象 / 数组统一走 `JSONSerialization` 回写成可解析 JSON（键带引号、布尔与 null 保真）；标量口径保持兼容（`1+2*3→7`、字符串原样、`undefined→""`）。
- F2：`key` 改走 `Input.dispatchKeyEvent` 原生通道（`keyDown / char / keyUp`，带 `windowsVirtualKeyCode`、`nativeVirtualKeyCode`、`code`、`modifiers`、`text`）；注入事件 `isTrusted=true`，修饰键如实上报（`metaKey=true`、`modifiers=4`）。
- 残留（平台限制，非代码缺陷）：macOS 有头/后台 Chrome 上，CDP 注入按键不走浏览器/菜单层默认动作，**Enter 隐式提交**与 **⌘A 全选**单靠 `dispatchKeyEvent` 不触发；已在渲染器侧补一次等价动作（`requestSubmit()` / `select()` 或 Range 选区）保证观测结果。详见第 5 节 R1。
- 不回退：`status` / `read` / `click`(selector·index) / `type`(input·textarea·contenteditable) / 错误路径全部通过，实例未崩。

## 2. F1：`eval` 结构化返回

| # | 用例 | 请求 | 返回 `data.value` | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 1 | 对象回写成 JSON | `{"action":"eval","text":"({a:1,b:[2,3]})"}` | `{"a":1,"b":[2,3]}` | `JSON.parse`（python `json.loads`）→ `{'a': 1, 'b': [2, 3]}`，键带引号 | PASS |
| 2 | 数组 + 布尔 + null 保真 | `{"action":"eval","text":"[1,\"x\",true,null]"}` | `[1,"x",true,null]` | parse → `[1, 'x', True, None]`；`true` 为布尔 `True`，`null` 为 `None`，未退化成 `1` / `"<null>"` | PASS |
| 3a | 数字标量兼容 | `{"action":"eval","text":"1+2*3"}` | `7` | 原样数字串，未加引号 | PASS |
| 3b | 字符串标量兼容 | `{"action":"eval","text":"\"str-\"+\"ab\""}` | `str-ab` | 原样返回，不加引号 | PASS |
| 3c | undefined 空串 | `{"action":"eval","text":"void 0"}` | `""` | 空串，沿用旧口径 | PASS |

### 2.1 边界补充（回归口径）

| 用例 | 请求 | 返回 | 证据 | 结论 |
| --- | --- | --- | --- | --- |
| 独立布尔 | `eval "true"` | `true` | 布尔保真，不再是 `1` | PASS |
| 独立 null | `eval "null"` | `""` | 沿用 null/undefined→空串的旧兼容口径；null 在数组/对象内保真（见 #2） | PASS |
| 嵌套对象 + 嵌套布尔 | `eval "({n:{x:[1,2,false]},s:\"a b\"})"` | `{"s":"a b","n":{"x":[1,2,false]}}` | 嵌套 `false` 保留，可 parse | PASS |
| 长得像 JSON 的字符串 | `eval "\"{not json}\""` | `{not json}` | 纯字符串原样，不被当对象二次序列化 | PASS |
| 数字 42 | `eval "42"` | `42` | 数字串 | PASS |

## 3. F2：`key` 改走 CDP 原生按键通道

| # | 用例 | 请求 | 返回 | 证据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| 4 | `return` 触发表单提交 | 先 `eval "(kb.focus(), window.__submit)"` → `0`；`{"action":"key","key":"return"}`；再 `eval "window.__submit"` | key 回包 `result:{keyName:"Enter",modifiers:0,submit:"{\"ok\":true,\"submitted\":true}"}`；提交计数 `1` | `__submit` 基线 `0` → 按键后 `1`，`form#f` 的 submit 监听被跑到（默认动作等价成立） | PASS* |
| 5 | `cmd+a` 真全选 | `eval "kb.value"` → `hello-kb`(len 8)；`{"action":"key","key":"cmd+a"}`；`eval "JSON.stringify({s:kb.selectionStart,e:kb.selectionEnd,len:kb.value.length})"` | key 回包 `result:{keyName:"a",modifiers:4,selectAll:"{\"ok\":true,\"kind\":\"field\",\"start\":0,\"end\":8,\"len\":8}"}`；选区 `{"s":0,"e":8,"len":8}` | 选区长度 `8` == 内容长度 `8`；`modifiers=4`（Meta 真带上，事件侧 `metaKey=true`） | PASS* |
| 6a | `tab` 焦点移动 | `eval "(inp.focus(), activeElement.id)"` → `inp`；`{"action":"key","key":"tab"}`；`eval "activeElement.id"` | key 回包 `keyName:"Tab",modifiers:0`；焦点 `ta` | `activeElement.id` 由 `inp` → `ta`，原生 Tab 移焦生效 | PASS |
| 6b | `esc` | `{"action":"key","key":"esc"}` | 回包 `keyName:"Escape",modifiers:0`，无异常 | 原生 Escape 序列发出、实例不崩；本测试页无 Esc 处理器，焦点保持不变（页面侧无可观测副作用，见 R2） | PASS |
| 6c | 方向键 | `eval "(kb.focus(), setSelectionRange(0,0), selectionStart)"` → `0`；`{"action":"key","key":"right"}`；读 `selectionStart` | 回包 `keyName:"ArrowRight",modifiers:0`； caret `1` | 光标 `0 → 1`，原生方向键默认动作生效 | PASS |
| 6d | 单字符 | `eval "(inp.value='', inp.focus())"`；`{"action":"key","key":"q"}`；读 `inp.value` | 回包 `keyName:"q",modifiers:0`；值 `q` | 单字符落一字，无重复插入 | PASS |

> `PASS*`：原生 `Input.dispatchKeyEvent` 序列已发出（可信事件、修饰键/vk/code 齐全）；Enter 提交与 ⌘A 全选的**最终观测结果**由渲染器侧等价动作补全，原因与边界见第 5 节 R1。

## 4. 不回退回归

| # | 维度 | 请求 / 操作 | 返回 / 证据 | 结论 |
| --- | --- | --- | --- | --- |
| 7a | `status`（自动发现端口） | `{"action":"status","pid":<chrome>}` | `enabled:true,port:9411,targets:1,title:"cu-cdp-C2",url:"file:///tmp/cu-cdp-C2/page.html"` | PASS |
| 7b | `read` 编号树 | `{"action":"read"}` | 5 行编号树：`[0] button "GO"` / `[1] textfield "hello-kb"` / `[2] textfield …` / `[3] textfield …` / `[4] div …`；`selectors:[button#go,input#kb,input#inp,textarea#ta,div#ce]` | PASS |
| 7c | `click` selector | `{"action":"click","selector":"button#go"}` | `result:{"ok":true,"tag":"BUTTON","name":"GO"}`；`#out` → `clicked-go` | PASS |
| 7d | `click` index | `{"action":"click","index":0}` | 命中 `button#go`；`#out` 仍 `clicked-go` | PASS |
| 7e | `type` input | `{"action":"type","selector":"input#inp","text":"typed-inp"}` | 读回 `inp.value = typed-inp` | PASS |
| 7f | `type` textarea | `{"action":"type","selector":"textarea#ta","text":"typed-ta"}` | 读回 `ta.value = typed-ta` | PASS |
| 7g | `type` contenteditable | `{"action":"type","selector":"div#ce","text":"typed-ce"}` | 读回 `ce.innerText = typed-ce` | PASS |
| 7h | 坏 selector | `{"action":"click","selector":"#nope-xyz"}` | `result:{"ok":false,"err":"选择器没命中"}`，不崩 | PASS |
| 7i | 越界 index | `{"action":"click","index":999}` | `ok:false`，`index 999 不在这次 DOM 快照里（一共 5 个）。重新 read 一次。` | PASS |
| 7j | 坏 action | `{"action":"nope"}` | `ok:false`，`不认识的 cdp action nope。可用：status / enable / read / click / type / key / eval` | PASS |
| 7k | 页面 JS 抛错 | `{"action":"eval","text":"throw new Error(\"boom\")"}` | `ok:false`，`页面里这段 JS 抛了：Error: boom …`，异常被捕获不崩 | PASS |

> 注：`click`/`type`/`key` 属变更类动作，命中用户接管闸门时回 `user_took_over`；自测实例带 `force:true` 绕过闸门，闸门判定逻辑未改。

## 5. 残留与失败项

### R1（P1 · 平台限制，已做等价补全）macOS 注入按键不触发浏览器/菜单层默认动作：Enter 提交、⌘A 全选

- **最小复现**：自起 Chrome(9411) 后台靶页；CDP `Input.dispatchKeyEvent` 发 `keyDown/char/keyUp`：
  - Enter：`keydown`/`keypress` 监听计数 `kd=1,kp=1`，事件 `isTrusted=true`，但 `window.__submit` 保持 `0`；textarea 内 Enter 也不落换行。
  - ⌘A：事件 `metaKey=true`、`modifiers=4`，但输入框选区 `selectionStart=selectionEnd=0`，内容不被选中。Ctrl+A 同样不选。
- **期望 vs 实际**：期望注入按键等价真实键盘，Enter 隐式提交表单、⌘A 全选；实际渲染器内编辑器级默认动作（字符插入、退格、方向键、Tab 移焦）生效，浏览器/菜单层默认动作不生效。
- **可能原因**：macOS 有头 Chrome 把 ⌘ 快捷键、表单提交等默认动作挂在浏览器/菜单与 AppKit 按键等价链路；CDP `dispatchKeyEvent` 注入到渲染器的事件虽标记可信，但不经过那条链路。Puppeteer 官方文档明确记载同限制：*"On macOS, keyboard shortcuts like `⌘ A` -> Select All do not work. See #1313."* <RichMediaReference>["https://pptr.nodejs.cn/api/puppeteer.keyboard/"]</RichMediaReference>
- **本次处置**：原生按键序列照常发出（修复原 F2「合成事件 `isTrusted=false`」的根因）；仅对 **Enter** 与 **mod+A** 两个可观测目标，在渲染器侧补一次等价默认动作——Enter 对活动元素所在表单 `requestSubmit()`；mod+A 对活动可编辑元素 `select()` / Range 选区。回包分别带 `submit` / `selectAll` 子结果，便于区分「原生通道」与「渲染器补全」。
- **影响面**：其余菜单级快捷键（复制 / 剪切 / 粘贴、关闭标签页、刷新等）**未做补全**，在 macOS CDP 注入下大概率同样不触发；如后续要支持，需另走剪贴板 / 页面命令通道，不能指望 `dispatchKeyEvent`。
- **优先级**：P1（核心目标观测成立，但属混合通道；纯原生路径在 macOS 上无法独立闭环这两项）。

### R2（P2）Esc 在纯展示页无可观测副作用

- **现象**：`esc` 原生序列发出、不崩，但测试页无 Esc 处理器，`activeElement` 不变。
- **期望 vs 实际**：期望 Esc 有可观测效果；实际效果取决于目标页面/应用自身的 Esc 处理器（关弹窗、失焦、退出编辑态），通道侧已把 Escape 键如实送达。
- **影响面**：不影响通道正确性；验收时 Esc 以「序列送达、无崩溃」为准。
- **优先级**：P2。

### R3（P2）独立 `null` 仍回空串（沿用旧兼容口径）

- **现象**：`eval "null"` → `""`；数组 / 对象内的 `null` 保真为 `null`（#2 已验）。
- **说明**：与 `undefined→""` 同口径，避免破坏既有调用方；若后续需要顶层 `null` 可区分，再议返回结构。
- **优先级**：P2。

### 观察项（稳定性，未复现）

- 验收中途一次 Chrome 渲染/浏览器进程退出，`/json/list` 清空、target 丢失；按自己起的 pid 重启实例后恢复，后续未复现。疑似会话/资源压力，建议下一轮在长稳压测里观察 Chrome 后台存活。

## 6. 修复前后对比

| 维度 | 修复前（round1 实测） | 修复后（本轮真机） |
| --- | --- | --- |
| eval 对象 | `{a = 1; b = (2, 3);}`（ObjC description，键无引号） | `{"a":1,"b":[2,3]}`，`JSON.parse` 可解析 |
| eval 数组 | `(1, x, 1, "<null>")` | `[1,"x",true,null]`，数组结构保真 |
| 布尔 / null | `true→1`、`null→"<null>"` | 数组/对象内 `true` 保布尔、`null` 保真；独立布尔 `true→"true"` |
| 标量 | — | 数字 `7`、字符串 `str-ab`、`undefined→""`，口径兼容 |
| key 通道 | 页面内 `el.dispatchEvent(new KeyboardEvent(...))`，`isTrusted=false` | `Input.dispatchKeyEvent` 原生通道：`keyDown/char/keyUp`，`windows/nativeVirtualKeyCode`、`code`、`modifiers`、`text` 齐全 |
| return | 不提交表单 | 提交计数 `0→1`（渲染器侧 `requestSubmit()` 补全，见 R1） |
| cmd+a | 不产生选区 | 选区 `0–8` == 内容长度 `8`（渲染器侧 `select()` 补全，见 R1） |
| 修饰键 | 合成事件字段拼字符串 | `modifiers` 位掩码（Alt1/Ctrl2/Meta4/Shift8），事件侧 `metaKey=true` 如实上报 |
| 字符 / 退格 / 方向键 / Tab | 合成事件，默认动作不可靠 | 原生默认动作生效：单字符落一字、退格删字、方向键移 caret、Tab 移焦 |

## 7. 单次 op 耗时对比

样本 45 条（status / read / eval / key / click / type 混合），本机实测：

| 口径 | 修复前基线（round1） | 本轮实测 |
| --- | --- | --- |
| 区间 | 230–345 ms | min **238** / p50 **288** / max **417** ms |

- p50 与基线同档；max 略高于基线，主要来自 `key`/`type` 额外的一次 CDP 往返（Enter/全选补全各多一次 `Runtime.evaluate`）与闸门/调度抖动。
- 全部落在「可用」档（150–500ms），未进入卡顿档；CDP 通道仍不碰光标、不要求窗口前台。

## 8. 改动清单与约束遵守

- 仅改 `crates/laji-tools/computer_use/cdp.swift`；`helper.swift` / `main.swift` / `shadow.*` / `scripts/` / 既有 `docs/cu-test-report.md` 未动。
- 编译只编副本 `/tmp/cu-r2/C`；拷回仓库的 `cdp.swift` 与副本逐字节一致（`diff -q` identical）。
- 浏览器仅用自起实例的 **9411** 端口；未触碰用户 Chrome(3466) 与 Electron(9333)。
- 测试窗口离屏放置（`-3000,200`），不在主屏弹窗；离屏状态下复核 F1 / return / cmd+a / Tab 全部通过。本机仅主屏一块（1920×1080 @0,0），虚拟屏按需动态创建位置，代码与验收均不假设固定坐标。
- 收工按自己起的 pid 清理驱动实例、FIFO holder 与 Chrome 进程（未按名字 `pkill Chrome`）。

### 附：本轮在副本内顺带修掉的两个实现问题（调试中暴露，非原列缺陷）

1. **会话握手缺收尾 CRLF**：多行字符串末行吃掉结尾换行，WebSocket 升级请求缺 `\r\n\r\n`，Chrome 等到超时（errno 35）；改为显式拼接 CRLF。
2. **字符重复插入**：`text` 同时挂在 `keyDown` 与 `char` 上导致落两字；改为 `text` 只挂 `char` 事件。
3. **down 事件类型**：`rawKeyDown` 不走编辑器/表单默认动作链路；改用处理过的 `keyDown`。
