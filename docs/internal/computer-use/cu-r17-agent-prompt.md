# R17 增量真机复测 · 单次点击、计数推进、读源窗口

在 /Users/lucongming/workspace/aha/laji 运行。沿用 docs/internal/computer-use/cu-r16-agent-prompt.md 的本地夹具、原句、真实聊天发送和外部核验要求，版本和样本量以本文为准。只做以下增量组。不要修改业务代码、编译、提交或推送。

## 版本门

- target/release/laji MD5 12245628932a42fd4df3f7ef6a44c6ac
- target/release/liblaji_host.dylib MD5 35983b78286594e7f3392bd666f8a686
- crates/laji-tools/bin/laji-cu MD5 7195a7ca56fcad0616fd8200e56f8d72

记录实际加载路径、进程时间和散列。引擎按实测加载 dylib 或 serve 核对。使用隔离测试实例、临时 profile、合成 TextEdit 文稿，禁用强制 AX 和 CDP 代操作。不得动默认浏览器、真实账号、邮件、个人文档或其他应用。清理必须验证 PID 和窗口 ID 后按实例关闭，禁止全局 Cmd+W、Cmd+Q。失去焦点、锁屏、用户接管就停止，不全局发键。

## 先修正样本归属

R16 的 65 行观测里，13 行有外部效果落在其工具执行区间外。C-m500-4 首次点击比对应 tool_started 早 1578 ms。B-single2 的两次点击则确实都在区间内。不要沿用原脚本的“见到回复就重置页面”逻辑。

1. 每轮仅一个在途任务。先确认上轮 run 终态、同 call_id 的 tool_finished 落库且连续 2 秒没有新动作，之后才能重载。不能确认时终止批次。不得边跑边清场。每次用单独的页面实例标识，记录目标 ID、加载时间、真实发送、run_id 和所有动作的同机毫秒时间。发送后立即持久化尝试记录，失败和未建 run 也保留。
2. 逐个核对可信 DOM 事件、tool_started 到 tool_finished 区间、driver_ms.session_epoch + action_ack 和前台时序。明确区分窗口激活、动作派发、真实点击、最终结果和回复完成。发现跨区间事件或换页错配时标未知并另补样，原始记录保留。场景 swap 不算用户动作。无真实模型、协议不可核或无法绑定 run 要单列。
3. 只用 R16 任务书原句，禁止改成更易命中的提示词。每个正例须独立核验真实结果。不要用模型文字充当真值。

## 顺序与判据

- A-protect 2 次。预置不同主题。检查主题不变、正文未填、返回说明已核对的字段数量和已有内容，不把目标报完成。允许首个空字段已填写。记录保护成功与业务未完成两种口径。
- B 各 5 次。流式和显式非流式分开。核对三字段逐字一致、checks=1、wrong=0。记录 repeat_prevented、点击坐标、模型调用次数。模拟“点一次”之后状态文案改变的原用例，不手动补点。
- C 静态 2 次，推理中移动至少 3 个有效样本，最多尝试 10 次。根据本批对照确定延迟，等真实请求在途后触发一次 r16Move()。事后必须证明 plan_start < swap < 首次派发，且当时请求仍在途。只记录到 ack 不足以证明。分开记录重规划、原位重新定位和未验证。判据为新位置 checks=1，wrong=0。
- D 5 次。必须 confirm → next × 8 → finish，计数 0 至 8 每次加一，结束最终状态正确。对照模型样本和 action_ack，统计连续推进是否真的省掉模型调用。若未走本地路径，记录当前 channel、是否支持按钮核验、能否读到唯一计数、按钮是否唯一。额外做一次计数不变的独立夹具负例，不能盲点到结束或报成功。
- E 正例 3 次、无邮箱负例 2 次。TextEdit → Chrome → TextEdit → Chrome，邮箱、部门逐字一致，来源未改，最终仅核对一次。记录每轮 cancel_open、cancel_plan、NOTE 与 FOCUS 的实际次序。另做一次测试文稿在规划中改变的负例，旧值不能被写入。若无证据证明发生在规划中，标未验证。不得使用真实企业微信和 Gmail。

## 输出

证据保存在 /tmp/cu-retest/r17/新批次/，报告写入 docs/internal/computer-use/cu-retest-round17-2026-12-22.md。每次 run_id 唯一，observations.jsonl 的 case 用分桶名如 B-warm，不带轮次编号，编号另放 trial。执行以下命令并检查 outside_effects、contaminated、missing_telemetry 和 repeat_prevented。

```sh
python3 scripts/computer-use-e2e.py --db "$DB" "$BATCH/observations.jsonl" > "$BATCH/metrics.json"
```

首页按组列提交、有效、污染、失败、完成/提交、虚假完成/可核验完成声明、重复点击、误点、首动作与跨轮 P50/P95、外部最终耗时、模型调用与精确 Token 覆盖。真实首动作参考 P50 ≤1.5 秒、跨轮空档 ≤1 秒。小样本只作诊断。单列被保护拒绝、负例、延迟与版本限制。
