# R14 增量验收 · 只跑以下四组

请直接执行并交付实测结果。仓库位于 `/Users/lucongming/workspace/aha/laji`。对照 `docs/internal/computer-use/cu-retest-round13-2026-12-21.md`。不要重编译、改业务源码、提交或推送。无需重跑长文、完整草稿、内存压力、模型端到端或其他历史验收。

使用 `crates/laji-tools/bin/laji-cu`，MD5 应为 `8ccf400ab6abb53e5be48a2683de1a88`。把当前驱动冻结到新建的 `/tmp/cu-retest/r14/<批次>/`，校验实际执行文件及进程路径，先执行冻结副本的 `--self-test headless_queue` 和 `--self-test control`，然后使用常驻 `--headless` 真机测。复制 R13 的 `/tmp/cu-retest/r13/b1/{scripts,html}/` 作参考，检查所有硬编码路径、旧驱动、端口和 PID，禁止直接运行旧脚本覆盖证据。

仅用独立临时 Chrome profile 和本地夹具。不要接管任何现有浏览器，不操作真实邮件或点击发送。系统锁屏、无权限或用户接管就停下受影响的操作，记录阻塞。每轮固定 PID、run_id、窗口身份，异步读取 JSONL，每次布防用新正整数令牌。按响应 id 和事件 observation 分流，记录接收时间。保留每次请求、完整元数据、截图和失败现场。条件不同的样本分开统计。

## 1. 双窗口切换

复用 R13 G1 双窗口场景。两个窗口有不同的固定视觉标识和动态计数器，同 PID、同 run、不同窗口 ID。每窗首次建流单列，再交替 30 次。与 R13 一样，本组不传 observe_changes，使用 frame、regional=true、max_edge=1600。核对每帧真实窗口、图片标识、seq、age_ms、capture 和客户端墙钟延迟。不要靠标题或窗口索引单独判断身份。

对比 R13 纯流 0/28、P50 367.25 ms、P95 372.4 ms。目标为热切换纯流 ≥95%、P95 ≤100 ms、串窗 0 次。stream_after_fallback 计入回退。另在不发命令的情况下等待 9 秒再切回，验证备用流到期后可恢复，不混入热样本。

## 2. 首帧与导航时序

- 重复 10 次 finish → 新 run → 首次 frame 带 observe_changes。不预热、不补第二帧。记录 capture、armed、observation_state、令牌、帧序号和墙钟耗时。首帧后在本地页触发按钮变化，等待通知期间不再向驱动写入任何命令。目标首帧 10/10 正确布防且收到对应事件。失败时另记第二帧诊断，不并入首帧成功率。
- 同窗导航结束后立即请求 frame，原参数和新增 `navigation:true` 做 10 对交替对照。两组都传 observe_changes，关闭自动变化；首帧响应后 2 秒才由测试页触发真实按钮变化。记录首帧耗时、早事件、真实命中、漏报和真实通知延迟，分别与 R13 立即布防 10/10 早事件对比。首次事件早于目标变化时单列，不要用重新布防的成功覆盖首次失败。区分合法的页面渲染变化和旧帧。不要用 delta_ms 当通知延迟。

## 3. 事件目标与光标

用 R13 双目标夹具，每轮从同一静态状态开始。A、B 同时变化，分别在**布防帧**给 A 或 B 传 region_target，另设无目标组。每组 5 次。坐标按包含工具栏的完整窗口映射至 0–1000，逐次从实际位置计算。先保存原 token 的 scene_changed.change_box，再用新 token 及相同目标取帧，记录 change_box、crop_box。核对事件和取帧是否都选中指定目标，禁止拿取帧结果代替事件。

按 R13 误报位置复测 2×20 光标，重点覆盖窗口左缘真实归一化框约 [5,127,7,155] 及相邻像素偏移，共 20 次。另测 8×8 彩色红点和单字符各 5 次，防止过滤过度。目标光标 0 误报、正例无漏报。

## 4. Chrome 默认网页树和字段定位

在无 --force-renderer-accessibility 的隔离 Chrome 中打开本地 r13-form.html，记录首次 read 及 300 ms 后 read 的 web_ax_nodes、web_ax_fields、web_ax_hint 和实际控件树。重复 3 次。按 name 分别点击收件人、主题、正文，不传 index。核对 verified 和页面 activeElement 是否为 to、subj、body。只测焦点，不输入和发送。只传 role=TextField 时，有两个网页候选或没有网页候选都应拒绝，不能选中地址栏。每次动作前更新快照。

默认模式看不到网页字段时保留失败结论，另用带旗标的临时实例对照 3 次，单独验证 placeholder 命名及按名点击，不能用对照组成功代替默认组。必要时补一个仅有 HTML id 的输入框，记录 AX 是否暴露该属性。

## 交付

输出 `docs/internal/computer-use/cu-retest-round14-2026-12-21.md`，如已存在则另存批次文件。首屏列 R13 基线、R14 实测 n/N、P50/P95、判定、证据路径。严格区分通过、失败、未验证、环境阻塞；逐项解释异常及最小复现。只清理本次启动的进程和临时 profile，保留原始证据。完成后返回报告绝对路径。
