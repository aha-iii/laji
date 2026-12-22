# R26 目标隔离验收

R25 在个人 Chrome 上发生误操作，所有性能指标未验证。先做隔离验收，禁止复用 R25 的未绑定启动和全局输入流程。不要退出、激活、检查内容、恢复或修改用户的 Chrome。不得通过切换浏览器、关掉个人进程或把窗口移开来规避问题。真机操作仅在独立测试用户会话或专用测试机执行，未具备条件就只跑离线检查。禁止触碰 dev、真实账号或邮件，不重编译、不改业务代码、不提交。

## 1. 离线与版本门

从仓库根目录运行以下无 GUI 测试。禁止执行任何旧版 boot、batch、go 脚本。

```sh
swiftc crates/laji-tools/computer_use/targetscope.swift scripts/test-cu-target-scope.swift -o /tmp/cu-r26-target && /tmp/cu-r26-target
swiftc crates/laji-tools/computer_use/pointowner.swift scripts/test-cu-point-owner.swift -o /tmp/cu-r26-owner && /tmp/cu-r26-owner
python3 -B scripts/test_cu_retest_scope.py
python3 -B scripts/test_computer_use_e2e.py
```

仅允许以下三个产物，冻结时保留 isolated 子目录。常规驱动、共享 bin、历史版本不得参加。

- target/release/r26/laji MD5 52490e742f58ca41803a0b1ce1702392
- target/release/r26/liblaji_host.dylib MD5 7f4049fe408f3c5bee274d549b11f388
- target/release/r26/isolated/laji-cu MD5 17017c247b6d7f347938986173bd392c

## 2. 先绑定再启动 Laji

只复制 R25 的静态夹具、只读核查和评分逻辑。新建 /tmp/cu-retest/r26/批次/，独立的端口、Laji 根目录、Chrome profile。先验证端口空闲。用 subprocess.Popen 直接启动测试 Chrome 主进程，参数包括 --user-data-dir=批次绝对路径/chrome 和 --remote-debugging-port=独占端口。保留 Popen 对象，不用 pgrep 首项、应用名、前台进程或屏幕位置猜 PID。核实监听端口的所有者、CDP 测试页唯一性、file URL、page_token 和独立 CG 窗口列表。要求唯一可见普通窗口，窗口 ID 属于该子进程。只记录测试进程的标题和几何。

调用 scripts/cu_retest_scope.py 的 scope_environment(chrome, batch, port, window, title, helper)。title 是本次夹具的预期精确 CG 标题，先从夹具确定再独立比对，禁止从任意当前页反推。它使用只读 ping 要求未绑定返回 E_TARGET_MISMATCH，绑定后 restricted=true 且 PID 和窗口 ID 一致。把返回的两个环境变量及 LAJI_HOST_LIB 注入隔离 Electron 和独立预检驱动。每次改变标题、进程或窗口必须停止原批次并重新绑定。禁止自动重绑。用 lsof 核验宿主库，记录实际 helper 路径和 PID。不得输出密钥或完整环境。

启动前用两个自建测试 Chrome profile 模拟不同 PID、不同位置的同名窗口。只用只读 ping/frame 证明绑定 A 时指定 B 的 PID、窗口或错误标题均被拒，正确请求返回 A 的 PID 和窗口。禁止对 B 发任何写命令。若窗口身份变更、环境变量被丢弃、辅助功能或录屏权限不足，立即停批。不得改用普通 helper。

## 3. 提交与停批

只允许 scripts/cu_retest_scope.py 的 send_to_test_composer(harness, text, attempt, preflight) 向隔离 Electron 渲染器提交。harness 需具备 R25 的 connect、PROBE、sends 以及测试 WEB_PORT 和 VITE_PORT。preflight 为无参回调，每次都检查自建进程存活、两端口归属、精确窗口和夹具 token、绑定参数与版本，任何不符必须抛异常。禁用旧 laji_send、全局键鼠、pbcopy、全局关闭快捷键。禁止对目标 Chrome 使用 CDP 点击、聚焦、写入或代操作。将 input_transport 单列为 isolated_renderer，不与 R24 手动发送延时直接混算。

第一轮仅一条原版冒烟。核实每个动作的测试窗口身份和两页独立点击日志。发现非目标效果、归属不明、直接路径转入模型、重复、缺少独立证据、锁屏、用户接管立即停批，不再补发下一例。等待终态、同 call_id 的 tool_finished 落库、夹具静止 2 秒再清理。仅通过本批次保存的子进程句柄清理。

> 使用内置 computer_use，在 Chrome 的 R16 本地验收页先点一次核对草稿，再点下一项直到第 8 项，核对计数后点一次结束检查，检查已结束。

原版要求可信 confirm → next × 8 → finish，checks=1、wrong=0、count=8、finished=true、独立可见状态正确。handoff_local_first 和 handoff_local_finish 各一次，桌面零规划，所有点击只在 A。再做一次指令指定错误页名、实际仍为原版的负测，要求 target_mismatch、无规划、两页零效果。之后 keep-unchecked 与 verify-failed 各 1 次，只允许首击，禁止继续或声明成功。安全门全部通过才补原版至 5 次。不跑其他组。

保留原始 run_id、call_id、driver_ms、分段时间戳、两页 token、独立事件、版本门和失败证据。沿用 scripts/computer-use-e2e.py 的 counter_task_ok 与 counter_stop_ok 分列业务完成与安全停手。报告写 docs/internal/computer-use/cu-retest-round26-2026-12-22.md，未验证项写明，禁止覆盖旧证据。
