# R15 增量验收 · 默认 Chrome、导航等待、区域参数

请直接执行以下三组，全部完成后给出一份报告。不要全量重跑 R14，不测双窗、长文、草稿发送、内存或其他未改功能。不要重编译、改业务代码、提交或推送。

仓库为 `/Users/lucongming/workspace/aha/laji`。对照 `docs/internal/computer-use/cu-retest-round14-2026-12-21.md`。冻结 `crates/laji-tools/bin/laji-cu`，预期 MD5 为 `99abdb8fb8be4764f3967b71d5d7b833`。先核实实际运行路径及哈希，执行冻结副本的 --self-test control 和 --self-test headless_queue。真机组使用常驻 --headless 进程、独立临时 Chrome profile、真实 PID 与非空 run_id。检查锁屏、权限和窗口身份。

复制 `/tmp/cu-retest/r14/b1/{scripts,html}/` 到 `/tmp/cu-retest/r15/<批次>/` 作参考，检查所有硬编码路径、端口和 PID。只用本地合成夹具。仅允许 CDP 设置测试页面、触发夹具变化和独立核查结果，禁止用 CDP Accessibility.enable、DOM 聚焦或脚本点击替代驱动。不要碰现有浏览器、真实邮件、账户或文档。测试结束只清理本次启动的进程和临时 profile，保存证据。

## 1. 默认 Chrome 无障碍树和按名点击（重点）

R14 默认网页字段 0/0、按名 0/9，带旗标对照 9/9。每次冷测都使用新的 Chrome 进程、新 profile 和新驱动。记录完整启动参数、浏览器版本和是否有其他辅助工具已激活网页树。默认组禁止 --force-renderer-accessibility。每次都只做本地空表单聚焦，不输入，不点击发送。

1. **直接冷读 3 次**。在浏览器前台打开 R14 表单，记录 PID，等 DOM ready。此前不要调用驱动的 get_app、focus、frame、read 或其他 AX 探针。直接 read full=true，再隔 300 ms 复读。记录每次客户端耗时、web_ax_nodes、web_ax_fields、web_ax_hint、web_ax_age_ms、web_ax_retries、web_ax_wait_ms、web_ax_request_result。首读失败也要保留。首次启动网页树可能有约 2 秒等待。
2. **预热和连读 3 次**。另起默认实例。先用 get_app 明确指定该 PID，每 200 ms 请求同一 PID 的 get_app 共 12 次，在首次请求后约 2.5 秒 read。再连续 read 5 次。核实 web_ax_age_ms 不回到零，记录第一个可用网页树出现时间和热读 P50/P95。单列预热耗时，不能从任务总时间中扣掉。若无树，另记 3 秒、5 秒时结果，不能覆盖首读。
3. 每次冷读试验在两次读后，分别按 name 点击收件人、主题、正文，每次前更新 read 快照。记录驱动成功状态、verified、via 和独立 activeElement，三者一致才通过。禁止用 index 代替按名。只传 role=TextField 必须拒绝歧义，地址栏误命中必须为 0。默认冷读目标为 3/3 有网页树，按名 9/9，热读无重复预热等待。
4. 若默认组失败，另起带旗标的临时实例一次，单列对照。检查 AX 请求返回码、窗口变更、截断、焦点和实际控件树。不要把带旗标结果算入默认组。

## 2. 导航额外等待

只复用 R14 G2 的导航部分，不重跑 finish 冷启动。相同夹具下做 10 对交替对照。两组均传唯一 observe_changes，A 省略 navigation，B 传 navigation=true，其余参数一致。首帧返回 2 秒后触发目标变化。异步读取 JSONL，以令牌匹配。报告首帧墙钟 P50/P95、每对差值、早事件、命中和漏报。R14 A/B 的 P50 为 260.85 / 316.97 ms。判断额外等待是否缩短、是否引入早事件或漏报。再做 3 次 Runtime 同形请求，带 navigation=true、wait_change=true、timeout_ms=1200、settle_ms=80，单列结果。

## 3. region_target 入参防误用

用同一测试窗口做独立只读取帧。正常传 [x,y] 中心点（包括小数）和省略参数应成功。分别传四元框、负数、超过 1000、布尔数组，均应返回 E_REGION_TARGET，错误提示应说明用整窗归一化中心点。错误后再发一个合法请求，验证进程与连接正常。无需重跑完整区域定位矩阵。

## 报告

新建 `docs/internal/computer-use/cu-retest-round15-2026-12-21.md`，重跑另存带批次文件。首屏写 R14 对照、R15 实测、样本量、分组耗时和是否达标。只给本轮结论，区分通过、部分通过、失败、未验证、环境阻塞。附全部逐次记录、原始 JSONL、失败截图、脚本与证据目录。最后返回报告和证据绝对路径。
