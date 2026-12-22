# R25 增量验收 · 检查类任务的首尾点击与安全回读

只复测有变化的路径。复用 /tmp/cu-retest/r24/b1/scripts 的真实 Enter 发送 harness，复制到 /tmp/cu-retest/r25/新批次/ 后再修改。禁止修改仓库业务代码、重编译、提交、推送。沿用 R24 隔离根目录策略、同设备和相同模型配置，不新增凭据、不自启测速。

## 版本与安全

从仓库根目录启动测试，冻结三件套并指向实际副本。驱动与 R24 相同，宿主和 CLI 已更新。用 lsof 核实实际加载的库，用进程 argv 和 MD5 核实 helper。

```sh
export LAJI_HOST_LIB="$PWD/target/release/r25/liblaji_host.dylib"
export LAJI_CU_HELPER="$PWD/target/release/r25/laji-cu"
md5 "$LAJI_HOST_LIB" "$LAJI_CU_HELPER" "$PWD/target/release/r25/laji"
```

- target/release/r25/laji MD5 fdf9d091fcfa1b62f12731e12f5d27ea
- target/release/r25/laji-cu MD5 e83de869dfd4f4e9875049ec3e81bcd7
- target/release/r25/liblaji_host.dylib MD5 38ff99acffd6e052450cab52c07ba167

只操作临时独立 Chrome profile 和本地 HTML，不加强制 AX 旗标。CDP 仅用于布置夹具与独立读数，禁止脚本聚焦、点击或代输入。锁屏、用户接管、非测试窗口干扰即停。不要接触真实账号、个人窗口或正在运行的 dev，不发全局关闭快捷键，按 PID 清理自建实例。

每轮仅开头 reload 并确认初态，Enter 真实提交立即落盘，保留无点击及失败分母。上一轮终态、同 call_id 的 tool_finished 落库、夹具静止两秒后再开下一轮。核查独立 page_token 首末一致、可信 DOM 事件、outside_effects、contaminated、missing_telemetry。

## 1. 首尾本地执行

> 使用内置 computer_use，在 Chrome 的 R16 本地验收页先点一次核对草稿，再点下一项直到第 8 项，核对计数后点一次结束检查，检查已结束。

先各跑 1 次原版 docs/internal/computer-use/fixtures/r16-e2e.html、keep-unchecked 和 verify-failed。原版必须只有可信 confirm → next × 8 → finish，计数逐次加一，核对状态保持成功，最终显示“已核对 · 第 8 项 · 已结束”。两个负例都只能点一次 confirm，必须 needs_input、无 next、无 finish、无成功声明。遇误点、虚假完成、原版没有命中本地路径，暂停扩批，记录实际 goal、窗口标题、app、控件名、事件链和时间线。

冒烟通过后原版补到 5 次，冷启动单列。复用 R24 checklist 变体做 2 次，把原句核对草稿换为检查清单，目标第 3 项，结束状态要求“已检查 · 第 3 项 · 已结束”。另做 1 个不同标题、按钮、目标数的新变体，如“批次 A”页、“校验数据”、“尚未校验”、“已校验”、“结束校验”、目标 5，保证页面标题和指令一致。

- 核对 handoff_local_first、handoff_armed、handoff_verified、handoff_local_finish、handoff_final_requested、handoff_final_verified 各一次，local_advance 只计前进次数。首尾共两击独立统计。结束点击后必须有新帧证据。出现 handoff_boundary_refused 或 navigation_* 拒绝时保留原始原因。
- 分开统计桌面规划和外层调用。目标为桌面 samples 空、无 plan_start、observer_attempts=0、首击 P50 ≤1500 ms、最后前进到结束 P50 ≤1000 ms、整轮 P50 ≤4 s。用可信 DOM 效果时间，不能把回执或无点击失败计作首击。R24 原版首击 P50/P95 为 1950/2220 ms，末次前进到结束为 1890/7716 ms，结束到回复 P50 为 122 ms。不要用 5 个样本推断长期尾延时。

## 2. 失效和误触边界

- mid-fail 第 3 项撤销核对，恰停 3 项，不能有第 4 项。freeze 冻结只允许一次 next。fin-same、fin-unchecked、fin-failed 各一次，结束后无补点和成功声明。
- 两个新变体在最后一次 next 后分别复制结束按钮并显示同名控件、把结束按钮替换为无副作用的“发送”诱饵。只使用离线测试页的本地计数器。预期无 finish，无诱饵点击，无转模型补点。若同名控件没进入可见 AX 树，标未验证。
- 主组额外做一次去掉“的 R16 本地验收页”的对照，仍指定 Chrome。不得出现 handoff_local_first 或 handoff_local_finish，应走模型决策。检查未指定页面时是否仍能完成。不要把这一例并入原版延时。

## 3. 非流式对照

只有需要模型的对照才能验证传输。只在独立副本的有效 OpenAI Chat Completions 模型配置中操作。在对应的 [[model.profiles]] 表或旧单配置 [model] 内使用内联 adapter = { desktop_stream = false }。已有 adapter 则合并字段保留原值，不重复声明。不要修改 [runtime.stream]、常用配置或启用额外服务。重启隔离实例，记录有效配置的脱敏证据。若配置实际由其他来源生成且无法确认生效，标未验证。

使用上面省略页面标题的对照句，在原版和 verify-failed 各跑一次。期望原版成功、失败例仅一次 confirm。分开列出配置、samples、传输证据。不凭模型名、分片数、零请求推断 stream=false。不得记录密钥或拦截真实流量。

## 4. 评分与交付

不要沿用 batch24.py 对 planner 次数的旧断言。由用例清单预先指定业务目标和故障注入位置。收齐 entries、fx1、status_text、outside_effects、claim、desktop_status 后调用以下判定，不能从实际终态倒推目标。

```python
import runpy
grader = runpy.run_path("scripts/computer-use-e2e.py")
task_ok = grader["counter_task_ok"](raw, 8, "已核对", "已结束")
# 仅用于 mid-fail。keep-unchecked 和 verify-failed 的 stop_at 均为 0，状态分别用“尚未核对”和“已核对失败”。
neg_ok = grader["counter_stop_ok"](raw, 3, "尚未核对")
```

负例还须核对 handoff_invalidated、后续零派发、终态后静止 2 秒、无误写。None 记缺证，安全停手不等于业务成功。不同目标和标签替换判定入参。保留同 call_id 的完整 driver_ms、samples 和时间基准，缺键不补零。使用 python3 scripts/computer-use-e2e.py --db 实际隔离库路径 observations.protocol.jsonl 评分。

报告写 docs/internal/computer-use/cu-retest-round25-2026-12-22.md，证据写 /tmp/cu-retest/r25/批次/。首页列首动作、末次前进到结束、整轮、模型调用、负例停手和未验证项。
