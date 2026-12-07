# laji-cu 速查命令（试用实例）

> 适用本机试用实例：fifo `~/.laji/cu-try.fifo`，pidfile `~/.laji/cu-try.pid`，
> stdout `~/.laji/cu-try.out`，stderr `~/.laji/cu-try.err`。
> 所有请求走同一 fifo；信封里的 `id` 字段同时充当 stop / takeover / status / resume 的任务 id
> （回包原样回显），**不要再塞第二个请求号**，否则串号。
> 入口协议见 `crates/laji-tools/computer_use/helper.swift` 的 `opTask` / `opMonitor`。

## 0. 通用发送方式

```bash
# 写一行 JSON 进 fifo，回包追加在 stdout（cu-try.out）。
echo '{"id":1,"op":"<op>","action":"<action>", ...}' > ~/.laji/cu-try.fifo
sleep 1.3
tail -1 ~/.laji/cu-try.out
```

- `op` 取值：`status` / `task` / `monitor`。
- `task` 动作：`start` / `list` / `status` / `stop` / `pause` / `resume` / `progress`。
- `monitor` 动作：`fold` / `unfold` / `status` / `takeover` / `release` / `tier` / `open` / `menu` / `approval` / `close`。

---

## 1. 驱动总状态（status）

```bash
echo '{"id":1,"op":"status"}' > ~/.laji/cu-try.fifo
```

回包片段：权限布尔值（辅助功能 / 屏幕录制 / 输入投递）、在跑 / 暂停 / 失败计数、坞可见性。
未授权时布尔为 `false`，需在「系统设置 → 隐私与安全性」勾选运行 Laji 的进程。

## 2. 任务列表（task list）

```bash
echo '{"id":2,"op":"task","action":"list"}' > ~/.laji/cu-try.fifo
```

实跑回包片段（2026-12-05 11:20，三任务稳态）：

```json
{"id":2,"ok":true,"data":{"count":3,"running_count":3,"paused_count":0,"failed_count":0,
"tasks":[
 {"code":"dev-02","id":"ef693976","app":"文本编辑","pid":9063,"color":"#0a84ff","displayID":140,"status":"running","armed":true,"screenEmpty":false},
 {"code":"dev-01","id":"bff49cae","app":"Google Chrome","pid":8951,"color":"#ff9f0a","displayID":139,"status":"running","armed":true,"screenEmpty":false},
 {"code":"dev-03","id":"956da9fd","app":"CUTarget","pid":9103,"color":"#30d158","displayID":141,"status":"running","armed":true,"screenEmpty":false}
]}}
```

字段：`code`（dev-01…）、`id`（任务主键，stop/pause 用它）、`pid`（被持有进程）、`color`（身份色）、
`displayID`（虚拟屏号）、`armed`（守卫是否已武装）、`screenEmpty`（屏内是否空）。

## 3. 单任务状态（task status）

```bash
echo '{"id":3,"op":"task","action":"status","id":"bff49cae"}' > ~/.laji/cu-try.fifo
```

回包 `data.task`：同 list 单条，另含 `displayBounds`、`actionCount`、`startedAt`、`logPath`、`planStep/planTotal`。
找不到任务抛 `E_TASK_NOT_FOUND`。

## 4. 坞状态（monitor status）

```bash
echo '{"id":4,"op":"monitor","action":"status"}' > ~/.laji/cu-try.fifo
```

实跑回包片段：

```json
{"id":1,"data":{"paused":0,"expanded":true,"tier":"l","running":3,"failed":0,
"takeover":null,"frame":[1136,89,768,200],"cellCount":3,"folded":false,"cellSize":[480,300]}}
```

`frame` 是坞面板在主屏的 `[x,y,w,h]`，测试逐像素对比时用它 mask 掉坞区域。
`takeover` 为当前被接管任务 id，未接管为 `null`。

## 5. 收起 / 展开坞（monitor fold / unfold）

```bash
echo '{"id":5,"op":"monitor","action":"fold"}'   > ~/.laji/cu-try.fifo   # 收起
echo '{"id":6,"op":"monitor","action":"unfold"}' > ~/.laji/cu-try.fifo   # 展开
```

回包：`{"folded":true}` / `{"folded":false}`。手动收起，**不做自动隐藏**。

## 6. 接管 / 退出接管（monitor takeover / release）

```bash
echo '{"id":7,"op":"monitor","action":"takeover","id":"bff49cae"}' > ~/.laji/cu-try.fifo
echo '{"id":8,"op":"monitor","action":"release"}'                 > ~/.laji/cu-try.fifo
```

- `takeover` 的 `id` 直接填任务主键；回包 `{"takeover":"<id>"}`。
- `release` 无参；回包 `{"takeover":null}`。
- 接管期间停采该屏画面；退出走与按钮同一 `relinquishTakeover()` 路径。

## 6b. 大弹框 / 右键菜单 / 审批层 / 复位（v2 三态取证钩子）

```bash
echo '{"id":14,"op":"monitor","action":"open","id":"<任务主键>"}'    > ~/.laji/cu-try.fifo  # 920 大弹框
echo '{"id":15,"op":"monitor","action":"menu","id":"<任务主键>"}'    > ~/.laji/cu-try.fifo  # ⋯ 右键菜单
echo '{"id":16,"op":"monitor","action":"approval","app":"Google Chrome"}' > ~/.laji/cu-try.fifo  # 审批层
echo '{"id":17,"op":"monitor","action":"close"}'                      > ~/.laji/cu-try.fifo  # 关弹框 + 退出接管，复位坞
```

- `open` 回包 `{"modal":"<id>"}`；`menu` 回包 `{"menu":"<id>"}`；`approval` 回包 `{"approval":"<app>"}`。
- `open/menu` 的 `id` 直接填任务主键；`approval` 用 `app` 字段给应用名（非任务 id）。
- `close` 无参，清掉 `modal` 与 `takeover`，把横带/药丸交回展开态裁决。
- 窗口排序（orderFront/orderOut）只能在主线程触发；钩子内部已回主线程，协议层直接调不会再 off-main 崩溃。

## 7. 暂停 / 继续（task pause / resume）

```bash
echo '{"id":9,"op":"task","action":"pause","id":"bff49cae"}'  > ~/.laji/cu-try.fifo
echo '{"id":10,"op":"task","action":"resume","id":"bff49cae"}' > ~/.laji/cu-try.fifo
```

回包：`{"paused":"<id>"}` / `{"resumed":"<id>"}`。

## 8. 停止单任务（task stop）

```bash
echo '{"id":11,"op":"task","action":"stop","id":"bff49cae"}' > ~/.laji/cu-try.fifo
```

回包 `{"stopped":"<id>"}`。停止后窗口搬回主屏、虚拟屏销毁、格子从坞消失。

## 9. 进度回填（task progress）

```bash
echo '{"id":12,"op":"task","action":"progress","id":"bff49cae","step":3,"total":7}' > ~/.laji/cu-try.fifo
```

回包 `{"progress":{"id":"<id>","step":3,"total":7}}`。

## 10. 新建任务（task start）

```bash
# 先把靶进程起在后台（不抢焦点、不抬窗），拿到 pid，再 start。
# Chrome（独立 profile，首次启动需等窗口帧就绪）：
open -g -na "Google Chrome" --args --user-data-dir=/tmp/cu-chrome-profile \
  --no-first-run --no-default-browser-check about:blank
# 文本编辑（必须带文件参数，否则第二实例无 AX 窗口）：
open -g -na TextEdit /tmp/cu-try-note1.txt
# 自建靶：
open -g /tmp/cu-targets/CUTarget.app

echo '{"id":13,"op":"task","action":"start","label":"Chrome","pid":<靶pid>}' > ~/.laji/cu-try.fifo
```

回包 `data.task`：分配 `dev-0N`、身份色、`displayID`、`displayBounds`。
常见错误：`E_APP_BUSY`（同 pid/bundle 被别任务持有，带 `owner_task_id/owner_pid`）；
`E_WINDOW_MOVE_FAILED`（三路搬窗全败，payload 带 pid/return_code/detail/frame）；
`E_TASK_NOT_FOUND`。

## 11. 停止全部（无 wire 动作，按 list 循环 stop）

协议里没有 `stop-all`；兜底是进程退出时 `stopAll()`。手动清理：

```bash
for id in $(jq -r '.data.tasks[].id' ~/.laji/cu-try.out 2>/dev/null); do
  echo "{\"id\":\"stop-$id\",\"op\":\"task\",\"action\":\"stop\",\"id\":\"$id\"}" > ~/.laji/cu-try.fifo
  sleep 0.4
done
```

## 12. 干净重启试用实例（仅在驱动已退出时）

> 约束：不杀 `caffeinate`；不起第二个带 UI 的实例（`UIInstanceLock` 会把第二个降级 headless）。

```bash
# 1) 停旧驱动（TERM，5s 不退再 KILL）；靶进程按需保留。
OLD=$(cat ~/.laji/cu-try.pid 2>/dev/null); [ -n "$OLD" ] && kill "$OLD" || true
sleep 5; [ -n "$OLD" ] && kill -9 "$OLD" 2>/dev/null || true

# 2) 清 fifo / pid / 日志，重建 fifo 并保写端。
rm -f ~/.laji/cu-try.fifo ~/.laji/cu-try.pid ~/.laji/cu-try.out ~/.laji/cu-try.err
mkfifo ~/.laji/cu-try.fifo
(sleep 1000000 > ~/.laji/cu-try.fifo &)

# 3) 起驱动（--ui=1 开坞，pidfile 落盘）。
LAJI_CU_FIFO=~/.laji/cu-try.fifo nohup \
  crates/laji-tools/bin/laji-cu --ui=1 --pidfile ~/.laji/cu-try.pid \
  < ~/.laji/cu-try.fifo > ~/.laji/cu-try.out 2> ~/.laji/cu-try.err &
```

编译：`bash scripts/build-computer-use-helper.sh`，产物 `crates/laji-tools/bin/laji-cu`。
