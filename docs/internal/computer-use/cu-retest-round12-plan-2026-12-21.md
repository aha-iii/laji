# R12 持续视觉复测（待真机执行）

驱动位于仓库 crates/laji-tools/bin/laji-cu。先确认冻结副本和正在启动的文件 MD5 均为 c2511048e0856207d513e54b339728fb。复制新的测试页面到独立的本地测试目录，不要覆盖 R11。只使用测试 Chrome 实例，显式 PID、同一窗口、同一常驻进程和固定非空 run_id。

## 视觉变化与时序

1. 打开 fixtures/r12-regions.html?mode=btn&delay=2000，每次导航只发生一次变化。先完成建流，等页面稳定再布防。每次 frame 使用唯一递增 observe_changes，regional=true，max_edge=1600。先核实 capture 和 observation，记录 frame_timing.seq。布防时已错过变更的样本单列。
2. 依次覆盖 btn、ad、target、typing、caret、static。每类至少 30 次。稳定标题和额外参数 title=1 分组，不把标题变化算作按钮命中。静态及光标用例应无误报。保留原始图片和逐次记录，不用首个成功样本代表整组。
3. 异步读取 JSONL，按 event 和 observation 双重匹配。不可复用上次读结果时的 token。比较 baseline_seq 和实际基准帧，事件 seq 必须严格更大。同一 token 最多一条。用页面 window.r12.mutation 与接收端同一墙钟的时间差估算延迟，另报时钟误差。delta_ms 是采集时间差，不能当成通知延迟。编码过程中已经发生变化时，立即收到事件本身不代表误报。
4. 在 btn 的变化前后截图定位按钮中心并映射为整窗 0–1000 坐标，不直接使用网页视口坐标。对 target 分别在变化后取帧请求中传和不传 region_target，记录实际发出的参数和返回的 box、detail.box。传入目标后局部图应覆盖按钮，未指定时应优先覆盖较大区域。changed_cells=-1 表示无有效基线，区别于 0。
5. 页面静止、频繁变化、最小化、恢复、同 PID 多窗口、finish 后立即重开任务分别测试。过期帧、旧 token、旧窗口画面不得参与新任务。使用 400/40 ms 和导航 1200/80 ms 两组等待参数。区分收到首个变化与页面真正稳定。

## 性能与资源

- 区分 stream、stream_change、stream_timeout、stream_after_fallback 和 screencapture_window。stream_after_fallback 已产生截图进程成本，不能算作纯热帧。单独统计首次可用流帧、回退次数、overview_reused 真值比例、热帧 P50/P95、通知命中率及误报率。
- 各跑 10 分钟静态和动画，另跑 20 次启动/停止。对驱动 PID 每秒采样 RSS、CPU、线程及子进程。finish 后无请求至少 60 秒，再测重新激活。关注 RSS 是否持续线性上涨及是否进入平台期。
- 本地模拟 HTTP 测试可用 cargo test --offline -p laji-runtime --lib desktop_image_wire -- --nocapture 复跑。流式和非流式分别覆盖局部图、单图限制、图片总预算、历史图和跨窗口隔离。此项不含真机采集、真实模型或公网延时。
