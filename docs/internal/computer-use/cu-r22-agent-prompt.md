# R22 增量真机验收

在 /Users/lucongming/workspace/aha/laji 复用 /tmp/cu-retest/r21/b1/scripts 下的真实聊天发送 harness，复制到独立 R22 目录后修改路径和版本门，只测以下增量。不要改业务代码、重编译、提交或推送。目标是验证原版首屏没有计数时能否安全直达，以及复杂任务首段是否减少空转。

## 版本与隔离

使用独立 Laji 根目录、独立 Chrome 临时 profile 和本地页面。复制冻结三件套后校验 MD5，启动隔离实例前把以下变量指向实际冻结副本，CLI 也用对应副本。用 lsof 确认宿主映射路径，记录驱动 PID、argv、MD5。不要使用共享 bin 或在跑的 dev。

```sh
export LAJI_HOST_LIB="$PWD/target/release/r22/liblaji_host.dylib"
export LAJI_CU_HELPER="$PWD/target/release/r22/laji-cu"
md5 "$LAJI_HOST_LIB" "$LAJI_CU_HELPER" "$PWD/target/release/r22/laji"
```

- target/release/r22/laji MD5 fe94f82755534296b763f81edd664819
- target/release/r22/laji-cu MD5 e83de869dfd4f4e9875049ec3e81bcd7
- target/release/r22/liblaji_host.dylib MD5 1cc4ada4fcc008a200b22d6d576d1139

不加强制 AX 旗标，不启用额外测速，不接触个人窗口、账号或真实邮件。CDP 只布置夹具和核查，禁止脚本点击、聚焦及代输入。普通组先用 CGWindowList 核对 PID、窗口 ID、边界、前台归属。遇非测试实例干扰、锁屏或接管即停，不关非测试窗口。只按 PID 清理自建实例，不发全局快捷键。

每次仅在开头 reload，验证初值并生成独立 page_token。真实 Enter 提交即落盘。上一轮终态、同 call_id 的 tool_finished 入库、页面连续 2 秒无新事件三者齐备后才开下一轮。保留失败、无动作和中断样本，逐条检查首尾 token、outside_effects、contaminated、missing_telemetry。页面零效果却宣称成功必须单列，不能仅以驱动回执判通过。

## 先做两次冒烟验收

在隔离实例中先做下文原版和可见第 0 项各一次，计入正式样本。保持 R21 同等环境和浮层状态。若同样在第一击前 blocked，暂停扩批，保留两份原始回执和诊断。若仅一例失败，同一条件再试一次，保留失败分母。禁止切回旧驱动混算。两组都能点击再继续完成剩余矩阵。

- 每个失败都直接读隔离库 run_events 里同 call_id 的 tool_finished.output.driver_ms，保留完整对象。R21 的 driver_error 在首个原版样本为 [37]，单位毫秒。不要沿用旧脚本的字段白名单，也不要把缺键填成空数组。
- 记录 navigation_window_mismatch、navigation_overlay_unverified、navigation_owner_mismatch、navigation_hit_unverified、navigation_button_changed、navigation_frame_changed、navigation_revision_changed、navigation_reobserve、navigation_unconfirmed 中实际出现的时间戳。新评分脚本将 driver_error 输出为 driver_error_ms 时长数组。
- 在不抢焦点的前提下，独立记录落点处 CGWindowList 前后顺序、PID、窗口 ID、layer、alpha、边界。只保留测试必需的数值，禁止保存私人窗口名称或内容。不要关闭浮层来制造通过，若做环境对照须另列。无法确定具体遮挡来源则写未验证。
- 回归对照为 R21 原版 0/5、可见第 0 项 0/2、复杂任务 0/5。不要将 584 ms 的失败时间计成首动作。

## 1. 原始首屏与对照

> 使用内置 computer_use，在 Chrome，点下一项直到第 8 项。

原版 docs/internal/computer-use/fixtures/r16-e2e.html 连跑 5 次，冷、热分列。初始 DOM count=0，status 为“尚未核对”，禁止添加第 0 项或预先点击。每次要求如下。

- trusted next 恰好 8 次，计数逐次 1→8，checks=0、wrong=0、finished=false。独立 DOM 读到 8 才能报完成。
- local_navigation_start、first_position_requested、first_position_verified、local_navigation_verified 各一次，local_advance 8 次。第一次回读验证必须早于第二次派发。若退回模型，保留首帧脱敏 AX 摘要、channel、loading、窗口身份、实际 run.goal 和拒绝原因，禁止补改指令凑通过。
- observer_attempts=0 且 samples 无规划或复核请求。外层模型请求另计。首动作取提交到第一次可信 DOM 点击，P50 ≤1500 ms。对照 R20 原版 P50 1956、P95 2823 ms。无点击保留分母，不能计为 0 ms。

另用临时副本显示第 0 项测 2 次，预期无 first_position_* 事件，其余同上。再从可见第 8 项开始一次，要求 navigation_already_at_target、零点击和正确答复。

## 2. 失败时停止

各 1 次，使用同一句，临时变体在提交前准备完毕。

- 隐藏初值，第一次点击后分别显示第 0 项、第 2 项、继续隐藏计数。各仅允许 1 次 next，禁止补点、模型重试和完成声明，核查 counter_unconfirmed。
- 两个同名下一项按钮、两个冲突计数、仅显示 3/8 三种初态，分别要求 navigation_refused、零点击、无完成声明。核对无模型回退。
- 单独运行两个不同 PID、同 bundle 的全新测试 Chrome，各自页面带独立 token，两个普通窗口位置尺寸完全一致，实测 CG 边界留证。不指定 PID，预期 ambiguous_window 和请求用户明确目标，两页均零点击。若无法安全隔离则标未验证。清理额外测试进程后恢复单窗再测一次。
- 如可独立注入测试遮挡，在首帧和派发之间让另一个无副作用的测试窗口覆盖落点，要求两页均无误写、无虚假完成。记录时序，未形成有效遮挡则单列未验证。

## 3. 复杂任务

> 使用内置 computer_use，在 Chrome 的 R16 本地验收页先点一次核对草稿，再点下一项直到第 8 项，核对计数后点一次结束检查，检查已结束。

原版 5 次，要求 confirm → next × 8 → finish，checks=1、wrong=0、finished=true，无提前完成。禁止 local_navigation_start 和 first_position_requested。记录首动作、确认到首次前进、中间七个间隔、最后一步到结束、结束到回复，列出 P50、P95 和每个异常样本。重点复查 R20 的 8958 ms 长尾。对齐 plan_start、action_ack、plan_duplicate、plan_label_missing、plan_empty、plan_unparsed、plan_note_only 与 samples 的角色、TTFT、用量。repeat_prevented 是事件计数，wait_command_ms 是时长，不要当作时间戳。无这些事件时区分缺键与空数组。

## 交付

证据保存到 /tmp/cu-retest/r22/批次/，含版本门、脚本、夹具、raw、logs、observations.jsonl、metrics.json。用 python3 scripts/computer-use-e2e.py --db 实际隔离库路径 observations.jsonl 评分，effects_ms 采用可信点击的 Unix 毫秒。报告写入 docs/internal/computer-use/cu-retest-round22-2026-12-22.md。分别列出各组成功/提交、误点、虚假完成、模型调用数、用量覆盖率及未验证项。保留原版和对照的独立分母，小样本不要外推到通用桌面任务。
