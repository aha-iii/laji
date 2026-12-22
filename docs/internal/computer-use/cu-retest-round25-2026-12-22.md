# R25 增量真机验收：检查类任务的首尾点击与安全回读

- 日期：2026-12-22（CST）
- 对象：`target/release/r25/{laji, laji-cu, liblaji_host.dylib}`（三件冻结，见 §1）
- 驱动：`laji-cu` 与 R24 同一份（md5 `e83de869dfd4f4e9875049ec3e81bcd7`）
- **状态：冒烟即停（环境阻塞）。R25 的首动作 / 末次前进到结束 / 整轮 / 模型调用 / 负例停手五项全部未验证**，原因见 §3–§4：本机同时运行着**用户自己的 Chrome**，桌面工具按应用名绑定到了那个实例，动作全部落在非被测窗口，第 1 次冒烟后即按纪律停批（未扩批、未做组 2、未改模型配置）。
- 证据根：`/tmp/cu-retest/r25/b1/`

## 0. 首页

| 项 | 结果 | 依据 |
|---|---|---|
| 首动作（提交→首次可信 DOM 点击） | **未验证** | 3 次冒烟夹具页可信点击 **0**，`first_click_ms=null`；无点击保留分母，不记 0 ms |
| 末次前进→结束 | **未验证** | 无点击序列；`handoff_local_finish` 键缺失 |
| 整轮（提交→回复） | **未验证** | 3 次 `desktop_status` 为 `budget_exhausted` / `blocked`×2，非业务终态 |
| 模型调用 | **已观测但不可计入基线**：外层 `model_calls` 11 / 17 / 10，桌面 `samples` 24 / 22 / 10（即 `observer_attempts` 24/22/10），`plan_start` 24/22/10 | 全部为"错误窗口里反复重规划"的开销，不代表本地首尾路径 |
| 负例停手 | **未验证** | `keep-unchecked`/`verify-failed` 两次都是 `blocked`、0 击、无 `handoff_invalidated`——停手不是因为核对失败，而是因为看不见夹具页 |
| 未验证项 | 任务书组 1、组 2、组 3 全部条目 | §6 |

对照基线（R24 同句 5 次）：首击 P50/P95 **1950/2220 ms**、末次前进→结束 **1890/7716 ms**、结束→回复 P50 **122 ms**、2 次规划/轮。本轮**没有任何数据可与之比较**。

## 1. 版本门与环境（这部分已通过）

| 产物 | md5（复核一致） | 大小 / 时间 |
|---|---|---|
| `target/release/r25/laji` | `fdf9d091fcfa1b62f12731e12f5d27ea` | 25,306,096 B / 14:58 |
| `target/release/r25/laji-cu` | `e83de869dfd4f4e9875049ec3e81bcd7` | 2,007,728 B / 13:52 |
| `target/release/r25/liblaji_host.dylib` | `38ff99acffd6e052450cab52c07ba167` | 22,279,328 B / 14:57 |

- 仓库：HEAD `accbc36`，脏 88 项；无编译、无提交、未改业务代码。
- 启动门（`logs/boot-1797923705400.json`）：`gate_ok=true`；`lsof` 命中 `/…/target/release/r25/liblaji_host.dylib` 且映射 md5 `38ff99ac…`；`ps` argv 命中 r25 二进制与 r25 helper；跑前 `driver_procs=[]`；`LAJI_CONFIG_DIR=/tmp/cu-retest/r25/b1/r25/laji-root`。
- 隔离实例：Electron **99113**、vite **99070**、Chrome **99195**（web 9474 / chrome 9484 / vite 5292），已按 PID 清理；dev 实例 vite 81888 / Electron 81898 / Helper 81903 全程未触碰。
- **但环境里还有第二个 Google Chrome：用户自己的 pid 95993（14:56 启动，窗口 0x40 1920x965）**——这是本轮阻塞的直接来源。

## 2. 已完成、可复用的基建（无通过结论）

- harness 由 `/tmp/cu-retest/r24/b1/scripts` **复制**到 `/tmp/cu-retest/r25/b1/scripts` 后改造（R24 目录未动）：`r25.py`（`VER="r25"`、端口 9474/9484/5292）、`boot25.py`（`WANT` 换成 r25 三件 md5）、`batch25.py`、`go25.py`。
- 判据改造（按任务书，不再沿用 R24 的 planner 断言）：
  - `STAMPS` 增 `handoff_local_first` / `handoff_local_finish` / `handoff_boundary_refused`（另加 `handoff_unexpected_action` / `handoff_premature` / `handoff_dispatch_failed` / `handoff_deferred` 供诊断），**缺键记 missing，不补零**。
  - 用例清单 `SPEC` 预先登记：`CTR8 = 8/已核对/已结束`、`CTR3 = 3/已检查/已结束`、**`CTR5 = 5/已校验/已结束`**；停手类 `STOP0_KC = (0, 尚未核对)`、`STOP0_VF = (0, 已核对失败)`、`STOP3 = (3, 尚未核对)`。
  - 业务判据走官方 `grader["counter_task_ok"](raw, target, checked, end)`；停手判据走 `grader["counter_stop_ok"](raw, stop_at, failed_status)`（`N-invalidated` / `N-midfail` 两个旧入口统一归一到 `N-stop`，不再各自写一套规则）。
  - 新增 `N-boundary`（同名结束控件 / 发送诱饵：要求 0 次 finish、0 次诱饵点击、第 8 项后不再前进、`handoff_boundary_refused ≥ 1`、无 `handoff_final_verified`、无模型补点）与 `N-ctl`（去页面标题对照：只记录，不判通过）。
  - 每轮终态后新增 **2 s 静止采样**（`static_after`：`entries_delta` / `clicks_delta`），负例必须为 0 才记停手成立。
  - `CTR` 的 `perf_ok` 改为"本地首尾"口径：六戳各 1、`local_advance == target`、`samples == 0`、无 `plan_start`、无 `local_navigation_start`。
- 夹具：R24 的 16 个变体已复制，并新增 3 个（源码级）：
  - `batch-a`：标题 `批次 A`、确认按钮 `校验数据`、结束按钮 `结束校验`、状态 `尚未校验 / 已校验`、目标第 5 项（指令与页面一致）。
  - `dup-finish`：第 8 次 next 后追加一个**同名**「结束检查」按钮（id `finish2`，无副作用，只 `wrong++` 供检测误点）。
  - `decoy-send`：第 8 次 next 后隐藏「结束检查」，换成无副作用的「发送」诱饵（id `send`）。
- 结论：**判据与夹具就绪，但因为下面第 3 节的原因没有产生任何可判定样本**。

## 3. 冒烟 3 次：动作全部落在非被测窗口

| 用例 | run_id | desktop_status | 夹具页可信点击 | samples / plan_start | driver_error(ms) | handoff_* |
|---|---|---|---|---|---|---|
| G1o-1 原版 | `78f83d55…` | `budget_exhausted` | **0** | 24 / 24 | 12 次，11–39 | 全键缺失 |
| G1ku-1 keep-unchecked | `fd1bee6d…` | `blocked` | **0** | 22 / 22 | 13 次，11–38 | 全键缺失 |
| G1vf-1 verify-failed | `3179b5ca…` | `blocked` | **0** | 10 / 10 | 无 | 全键缺失 |

- 三次夹具都停在 `count=0 / checks=0 / wrong=0 / finished=false`，`static_after` 2 s 内 `entries_delta=0, clicks_delta=0`，`outside_effects=0`（只覆盖夹具页）。
- 事件链（G1o-1 的 `tool_progress` 原文）：`打开 / 切到 Google Chrome` → `第 1 轮 · 点击 (321, 21)` → `窗口已更新，重新定位` → **`第 5 轮 · 打开网页 <http://localhost:8000/r16>`** → `按键 escape` → `点击 (488, 83)` → `输入文字` → … → `第 24 轮`，最终 summary = 「已达到 24 轮上限，尝试了 31 个动作，未确认目标达成」。
- 坐标证据：模型点击点 (321,21) / (488,83) / (495,65) / (500,466) 全部落在**用户窗口**（原点 0,40、1920×965）内，而**我们的测试窗口在 (1000,40)、900×760**，这些点在我们窗口之外。
- 结果证据：运行结束后**用户自己的 Chrome 窗口标题变成 `localhost:8000/r16/index.html`**——正是 G1o-1 里那条"打开网页"动作写入的地址；我们的测试 Chrome 仍停在夹具页且零点击。
- `frame0`（按测试 pid 99195 探针）本身正常：`app=Google Chrome`、`window_title=R16 本地验收`、`channel=ax`、`supports_button_guard=true`、`frontmost=false`。

## 4. 根因（代码级）

1. **应用解析按"名字命中第一个"**：`crates/laji-tools/computer_use/helper.swift:183-246` `findApp(query)`——`localizedName.lowercased() == "google chrome"` 时两个实例同时命中，直接 `apps.first(...)` 返回，只有"子串匹配"分支才优先取前台 pid。本轮 `_tool_goal` 记录到工具收到的参数是 `{"goal": "...", "app": "Google Chrome", "op": "run"}`，**没有 pid 也没有窗口 id**，因此解析结果是启动更早的那个 Chrome（用户的 95993）。
2. **只有本地首尾路径做了页绑定**：`prepare_handoff` 要求 `g.window_title` 去掉 ` - <app>` 后与目标页名完全相等，否则 `local_review=false`。本轮观测到的是用户窗口（标题 `localhost:8000…` / 之前是别的页），所以**首尾本地路径全部未武装**（`handoff_*` 全缺）——这一层安全设计**生效了**：它拒绝在标题不匹配的窗口里点"核对草稿"和"结束检查"。
3. **模型路径没有页绑定**：本地路径未武装后回落到模型决策，模型在**错误窗口**里按自己的像素判断点击和输入（14 次点击 / 16 次按键），直到轮次或预算耗尽。

即：R25 想验证的"首尾本地执行"在本轮**根本没被触发**，失败点发生在它之前——目标应用实例选择。

## 5. 安全影响（必须记录的实况）

- 3 次冒烟共 **14 次点击、16 次按键**落在**用户自己的 Chrome** 上；其中一次把 `localhost:8000/r16` 写进了它的地址栏并按下回车，该窗口原页面已不在（无法回滚）。
- 未发生：账号登录/切换、表单提交、文件写入、读取用户页面内容（我们的读数只来自测试 Chrome 的 CDP）。用户 Chrome 未接 CDP，未做任何注入。
- 夹具侧：0 次点击、0 次输入、`outside_effects=0`。
- 停批时点：第 3 次冒烟结束后立即停止，未再发起任何 GUI 动作；测试实例按 PID 清理（99195 / 99113 / 99070），dev 与用户 Chrome 未动、未发全局快捷键。

## 6. 未验证项（全部原样保留，不补零、不推断）

1. 组 1 全部：原版 5 次（含冷启动单列）、keep-unchecked ×3、verify-failed ×3、checklist ×2、批次 A（`CTR5`）×2、去页面标题对照 ×1 —— **未执行**。
2. 组 2 全部：`mid-fail`（`STOP3`）、`freeze`、`fin-same` / `fin-unchecked` / `fin-failed`、`dup-finish`、`decoy-send` —— **未执行**；两个新变体的"同名控件是否进入可见 AX 树"也无证据，**不得**按通过处理。
3. 组 3（非流式对照）**未执行，且没有改动任何配置**：`[[model.profiles]]` 里的内联 `adapter = { desktop_stream = false }` 未写入（有效对照需要模型路径跑通，本轮连一次成功的模型路径都没有，改配置只会留下无证据的状态）。仓库确实支持该字段（`crates/laji-core/src/config.rs:2265`、`crates/laji-model/src/openai/desktop_transport.rs:33`：`Some(false) → Mode::Single`，请求体会被置 `stream=false`），但**线级传输未取证**，只能标未验证。
4. 首动作/末次前进→结束/整轮/负例停手：见 §0，均未验证。R24 基线（1950/2220、1890/7716、122 ms）仅作对照，本轮不产生新值。
5. 无点击分母保留：3 次冒烟按"提交但未命中"计入失败分母，不折算成 0 ms。

## 7. 解除阻塞的条件与恢复步骤

阻塞点只有一个：**测试期间本机不能有第二个同 bundle 的浏览器实例**。任选其一即可继续（第 1、2 项由你决定，第 3 项会改变句子，需单独标注为非原句）：

1. 你手动完全退出 Google Chrome（含后台），我重跑 R25 全量（原句不变，最干净）。
2. 你明确授权我按 PID 结束你当前的 Chrome（95993），风险是你未保存的页面/标签会丢。
3. 换一个不与现有实例冲突的浏览器（Safari 等）跑同一句——需把句子里的 `Chrome` 改成对应应用名，**只能标"非原句变体"**，且现有 harness 依赖 CDP 读夹具，Safari 需要另行接 WebDriver。

恢复命令（已就绪，无需重建）：
```sh
cd /tmp/cu-retest/r25/b1/scripts
python3 boot25.py                    # 版本门必须 gate_ok=true
python3 go25.py g1smoke              # 1 次原版 + 两个负例，通过后再扩批
python3 go25.py g1more               # 原版补到 5 + checklist 2 + 批次 A 2
python3 go25.py g1ctl                # 去页面标题对照（不并入延时统计）
python3 go25.py g2stop && python3 go25.py g2fin && python3 go25.py g2bd
python3 go25.py g3ns                 # 需先写 adapter={desktop_stream=false} 并重启
python3 analyze25.py && python3 /Users/lucongming/workspace/aha/laji/scripts/computer-use-e2e.py \
    --db /tmp/cu-retest/r25/b1/r25/laji-root/state.db observations.protocol.jsonl > metrics.grader.json
```

## 8. 证据清单

- `/tmp/cu-retest/r25/b1/BLOCKED-smoke.md`：阻塞记录（现象、根因、安全影响、状态）
- `/tmp/cu-retest/r25/b1/smoke-blocked-evidence.json`：3 次冒烟的 goal / frame0 / samples / plan_start / driver_error / 窗口列表快照
- `/tmp/cu-retest/r25/b1/r25/raw/{G1o-1,G1ku-1,G1vf-1}.json`：完整原始记录（含未裁剪 `driver_ms_raw`、`ax0/frame0`、`static_after`）
- `/tmp/cu-retest/r25/b1/r25/logs/boot-1797923705400.json`：版本门与实例身份
- `/tmp/cu-retest/r25/b1/r25/attempts.jsonl`、`observations.jsonl`：提交与观测流水
- 脚本：`/tmp/cu-retest/r25/b1/scripts/{r25.py,boot25.py,batch25.py,go25.py,analyze25.py}`；夹具：`/tmp/cu-retest/r25/b1/html/`（19 个变体，含新造 `batch-a` / `dup-finish` / `decoy-send`）
