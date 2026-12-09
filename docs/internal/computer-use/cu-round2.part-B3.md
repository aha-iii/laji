# laji-cu 第二轮 B3 棒：最小化监视器坞 + 身份系统 交接报告

> 范围：按最新紧急口径，**停止往 UI 上加东西，只做减法**。坞 = 格子 + 右上角收起按钮；每格任务色条 / 状态点 / `编号 · 应用名` / 一行 HUD / 失败红框 / `⤢` 接管 / `⏹` 停止；收起成 48pt 圆钮；Esc 停当前；接管顶栏保留。
> 二进制：`/tmp/cu-r2/B3/laji-cu`（仓内 `crates/laji-tools/computer_use/` 编译，零 warning/error）。
> 自有隔离：fifo `/tmp/cu-in-B3`、stdout `/tmp/cu-B3-out.log`、stderr `/tmp/cu-B3-err.log`、pidfile `/tmp/cu-r2/B3/pid`。
> 未触碰：用户旧实例 **59372**（旧二进制 `./crates/laji-tools/bin/laji-cu`，全程存活）、豆包 / 用户 Chrome / Laji Electron dev。
> 证据目录：`docs/preview/round2-B3/`。
> 口径：没在真机跑过的项标 **未取证 / 部分**，不写「通过」。

## 0. 一句话结论

三条最小验收里，**① 1 任务坞见真画面、② 2 任务两格不串、③ 进接管 / 退出 / 真停** 均在真机跑通并留有截图与回包；折叠 / 展开 20 次压测驱动不崩。被砍的汇总指标不删代码，已挪进 `task list` / `task status` 回包字段。

## 1. 本轮改动（源码）

| 文件 | 改动 |
| --- | --- |
| `monitor.swift` | 最小化重写：砍掉头部汇总（在跑 / 暂停 / p50）、底部常驻说明条、app 审批浮层、ambient/switcher 两态、图例 / 齿轮 / 开关。保留格子 + 收起按钮；`CellView`：2px 任务色条、状态点、`dev-01 · target-kb` 标题、HUD 一句话 + 通道耗时 / 原因码、失败整格红框、`⤢`/`⏹` 按钮；`MonitorDock`：单窗网格、收起 48pt 圆钮、主线程 mutate；补 `orderFront`（坞面板此前创建后未置顶，`on=false` 不可见）；补 `monitor` op `takeover`/`release`（与格内按钮同一代码路径，供脚本 / 测试驱动）。 |
| `taskcore.swift` | `TaskState` 增 `code/colorHex`；启动按序分配 `dev-01…` + 8 色板；徽标底色用任务色、文案 `Laji · dev-01`；`decorateWallpaper` 生成右下角角标壁纸；任务搬入虚拟屏后 `unhide()`（隐藏态窗口被 ScreenCaptureKit 排除，格内会全黑）；`stop` 先置 cancelled、归档 audit.jsonl、搬窗回主屏、销毁虚拟屏。 |
| `helper.swift` | 审批闸门钩子（本轮不建 UI）；cancelled 闸门抛 `E_TASK_STOPPED`；审计失败 errCode 兜底 `E_ACTION_FAILED`；`injectToTask`（notify 档 AX / 直投 pid，allow 档才真 HID）；`task list/status` 回包补 `p50_ms`、`running_count`、`paused_count`、`failed_count`、`waiting_count`。 |
| `policy.swift` | `ApprovalDecision`（once/always/denied）+ 白名单持久化；配置项保留，本轮不挂审批 UI。 |
| `main.swift` | layout 自测适配新 `DockLayout.plan(count:)`。 |

## 2. 三条最小验收逐条

| # | 验收项 | 状态 | 证据 | 回包 / 复核 |
| --- | --- | --- | --- | --- |
| 1 | 起 1 个任务 → 右下角出坞，格内是那块虚拟屏真画面 | **通过** | `b3-01-one-task-dock.png` | `task start` 回包：`code=dev-01`、`color=#ff9f0a`、`displayID=108`、`displayBounds=[-1440,0,1440,900]`；`monitor status` `cellCount=1, running=1`。格内可见青色靶窗真画面。 |
| 2 | 起 2 个任务 → 两格并排，各自画面、各自 HUD 不串 | **通过** | `b3-02-two-tasks-dock.png` | 左格 `dev-01 · target-kb` 橙条 / 橙点，右格 `dev-02 · target-kb` 蓝条 / 蓝点（`#0a84ff`）；面板 `754×264` 并排两格，各格内靶窗独立。 |
| 3a | 点 `⤢` 进接管视图 | **通过** | `b3-03-takeover-enter.png` | 目标格任务色 3px 描边 + 遮罩顶栏 `dev-01 · target-kb · 你在用 · Esc 退出`，底部接管打字框；`monitor takeover` 回包 `takeover=<id>`。 |
| 3b | `Esc` 退出接管 | **部分（代码路径同，真机按键未手测）** | `b3-04-takeover-release.png` | 退出走与 `⤢` 按钮 / `release` op 同一 `relinquishTakeover()` 路径，回包 `takeover:null`。本地 `NSEvent` 监听只响应真实按键，本轮脚本未模拟物理 Esc；需人工按一次 Esc 复核。 |
| 3c | 点 `⏹` 真停：窗口回主屏、格子消失 | **通过** | `b3-05-after-stop.png` | `task stop` 后 `monitor status` `cellCount=1, running=1`（仅剩 dev-02）；靶窗 `pid=95420` 从任务屏搬回主屏 `(40,60)`，on-screen。 |

## 3. 附加复核

| 项 | 结果 | 证据 / 说明 |
| --- | --- | --- |
| 折叠 / 展开主线程安全 | **通过** | `fold`/`unfold` 连跑 20 次，驱动 pid 存活、stderr 无崩溃 / SIGTRAP；折叠态面板缩到 `48×48`（`b3-06-folded-circle.png`，probe `frame=[1856,87,48,48]`）。 |
| 编译 | **通过** | `LAJI_CU_OUT=/tmp/cu-r2/B3/laji-cu bash scripts/build-computer-use-helper.sh`，输出仅「已编译」，warning/error 行数 0。 |
| 自测 | **通过** | `--self-test layout / policy / state / headless` 均跑通；headless 分支 `dock_started=false, menu_installed=false, windows=0`。 |
| 回包字段 | **通过** | `task list` 含 `p50_ms / running_count / paused_count / failed_count / waiting_count`；`monitor status` 回坞 `frame`、`cellCount`、`takeover`、`folded`。见 `evidence-replies.jsonl`。 |

## 4. 未取证 / 遗留（不假装通过）

1. **真机 Esc 按键退出**：退出代码路径已验证（release 同路径），但物理 Esc 未在会话里手测；需人工按一次确认本地监听触发。
2. **动作后 HUD 刷新样本**：本轮未在靶窗上跑后台点击 / 输入，格内 HUD 停在缺省文案；`renderAction` 链路（涟漪落格内坐标、人话文案、通道耗时、失败原因码）代码在位，缺一条真机动作流水截图。
3. **壁纸角标 / 窗口徽标肉眼复核**：`decorateWallpaper` 角标与任务色徽标代码在位；本轮整屏截图未单独切到任务虚拟屏复核角标文字与徽标底色。
4. **失败红框真机样本**：失败态整格红框 + 红字 HUD + errCode 代码在位，未构造一次真实失败动作取证。
5. **审批流**：配置项 / 闸门钩子保留，按本轮口径**未建任何审批 UI**；白名单持久化未在真机往返复核。
6. 旧实例 59372 的坞与窗口在主屏右侧可见，与自有 B3 坞同屏叠加；截图里上方那排 `web-01 / dev-01 / term-01` 属于 59372，不是 B3。

## 5. 复跑步骤

```bash
# 起自有实例
rm -f /tmp/cu-in-B3 /tmp/cu-B3-out.log /tmp/cu-B3-err.log; mkfifo /tmp/cu-in-B3
(sleep 600 > /tmp/cu-in-B3 &)
LAJI_CU_FIFO=/tmp/cu-in-B3 nohup /tmp/cu-r2/B3/laji-cu --session round2-B3 \
  --pidfile /tmp/cu-r2/B3/pid < /tmp/cu-in-B3 > /tmp/cu-B3-out.log 2> /tmp/cu-B3-err.log &

# 起靶（离屏、隐藏），再 task start
bash /tmp/cu-r2/B3/launch-target.sh a
PA=$(cat /tmp/cu-targets/a.pid)
printf '{"op":"task","action":"start","label":"VS Code","pid":%d}\n' $PA > /tmp/cu-in-B3

# 接管 / 退出 / 停止
printf '{"op":"monitor","action":"takeover","id":"<task-id>"}\n' > /tmp/cu-in-B3
printf '{"op":"monitor","action":"release"}\n' > /tmp/cu-in-B3
printf '{"op":"task","action":"stop","id":"<task-id>"}\n' > /tmp/cu-in-B3
```

## 6. 证据清单

| 文件 | 内容 |
| --- | --- |
| `b3-01-one-task-dock.png` | 1 任务坞：格内虚拟屏真画面 |
| `b3-02-two-tasks-dock.png` | 2 任务两格并排，橙 / 蓝身份色各自独立 |
| `b3-03-takeover-enter.png` | 接管视图：任务色描边 + `你在用 · Esc 退出` 顶栏 |
| `b3-04-takeover-release.png` | 退出接管后 |
| `b3-05-after-stop.png` | 停止 dev-01 后仅剩 dev-02 一格，靶窗回主屏 |
| `b3-06-folded-circle.png` | 折叠态 48pt 圆钮 |
| `evidence-replies.jsonl` | `task list` / `monitor status` 回包原文 |
| `driver-stderr.log` | 驱动 stderr 全量（分配 / 搬窗 / 归档记录） |
