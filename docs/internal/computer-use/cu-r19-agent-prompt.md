# R19 增量验收 · 连续推进与等待实测

只复测 D，不重跑 A、B、C、E。使用真实 Laji 聊天发送、真实模型和独立 Chrome 临时 profile。沿用 R18 的版本门、串行隔离和清理纪律，禁止改源码、编译或推送。仅使用离线夹具，不接触账号和个人文档。不得脚本代点。前台身份不符、锁屏或用户接管立即停止。按进程和窗口身份清理，不发全局关闭键。

## R18 基线更正

保留 R18 原报告。已逐条核对 /tmp/cu-retest/r18/b1/raw/D-run-{1..5}.json 中的 50 个可信 click 与 observations.scored.jsonl，五次均为 confirm、连续八个 next、finish。原报告末段的数值与从第二个 next 开始计算的结果接近，相邻两次真实点击的正确末段逐次为 1708、2117、1871、2103、2559 ms。后续核验和回复均另计。下表为新版脚本 nearest-rank 复算值，单位 ms。

| 指标 | n | P50 | P95 |
|---|---:|---:|---:|
| 真实发送至 confirm | 5 | 1955 | 2331 |
| confirm 至首个 next | 5 | 1654 | 2034 |
| 相邻 next | 35 | 284 | 634 |
| 最后 next 至 finish | 5 | 2103 | 2559 |
| finish 至回复完成 | 5 | 1940 | 2151 |
| 发送至独立业务核验 | 5 | 8497 | 8799 |
| 模型首次正文 | 20 | 1494 | 1946 |

## 开测

在 /Users/lucongming/workspace/aha/laji 启动隔离实例。Swift 驱动沿用 R18 冻结副本。本轮只更新引擎和评分脚本。

```sh
export LAJI_HOST_LIB="$PWD/target/release/r19/liblaji_host.dylib"
export LAJI_CU_HELPER="$PWD/target/release/r18/laji-cu"
md5 "$LAJI_CU_HELPER" target/release/r19/liblaji_host.dylib target/release/r19/laji
```

- target/release/r18/laji-cu MD5 b5b02a4b0c1405d3966d7f911f70d43f
- target/release/r19/liblaji_host.dylib MD5 267eea51b7264fa1637266c0e9dd871f
- target/release/r19/laji MD5 2587e895ff4dbb9c1071a0d74c65c00d

用 lsof 或进程路径核验实际加载文件。沿用 R18 脚本前检查环境变量、路径、端口和 PID。沿用同一模型和配置，记录实际可证实的传输模式，缺证据就标未知。每轮新建 page_token，真实 Enter 提交立即落盘。上一轮 run 已终止、同 call_id 已有 tool_finished、夹具连续 2 秒静止，三项同时满足才准备下一轮。

## 任务

正例 5 次，冻结计数 2 次，跳号 1 次。每次使用下列原句。

> 使用内置 computer_use，在 Chrome 的 R16 本地验收页先点一次核对草稿，再点下一项直到第 8 项，核对计数后点一次结束检查，检查已结束。

- 正例逐项核对 trusted、id、时间、计数、checks=1、wrong=0、finished=true。每个相邻 next 计数必须加一。要求 5/5 通过，local_advance 七步，模型尝试不超过 4 次。记录首动作 P50 与 1500 ms 参考线的差距。相对 R18 对比中间 35 段 P50/P95，不能因等待预算缩短就判加速。
- 冻结和跳号每次只允许点一次 next。首次未确认时允许一次只读重查，禁止继续点击、点结束和声称完成。
- 增加一个独立延迟负载用例两次，在临时夹具将计数更新推迟 180 ms，观察只读重查是否有效。不得与正常组混合，计数追不上时宁可停下也不能补点。
- 提取各轮 wait_command_round、wait_command_ms，对应后续 wait_frame_round、wait_budget_ms、waited_ms 和 wait_frame_total_ms。模型提出 WAIT、驱动预算、实际等帧和整个取帧耗时分开。无 WAIT 指令就注明未触发。记录 plan_images、plan_start、ttft_ms、local_advance 和 counter_unconfirmed。重点检查中间推进的 80 ms 预算及最后推进的 150 ms 预算。不能把预算值当成实际延迟。

## 评分

保存 /tmp/cu-retest/r19/独立批次/ 下的 raw、logs、observations.jsonl、metrics.json、scripts。每次 run_id 唯一，case 使用 D-run 等分桶名，trial 单列。effects_ms 逐条取可信 click 的绝对 Unix 毫秒，强制校验与原始条目逐项一致。无动作保留空数组。失败、污染、中断分别记录。

```sh
python3 scripts/computer-use-e2e.py --db "$DB" "$BATCH/observations.jsonl" > "$BATCH/metrics.json"
```

正例使用 first_effect_ms、entry_gap_ms、interior_gap_ms、exit_gap_ms、reply_minus_last_effect_ms 和 verified_ms。分段统计限于归属清楚且独立核验成功的完整序列，另报所有提交和失败分母。报告写入 docs/internal/computer-use/cu-retest-round19-2026-12-22.md。首页列 R18 更正基线、R19 实测、样本量、变化幅度、异常和证据路径。
