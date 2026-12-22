# R20 · 首动作、连续推进和 Auto 模型实测

只跑本轮增量。不要修改源码、重编译、提交或推送。工作目录 /Users/lucongming/workspace/aha/laji。沿用 R18 的真实聊天发送、测试进程隔离、样本归属和安全清理要求。只使用独立 Chrome 临时 profile 和 docs/internal/computer-use/fixtures/r16-e2e.html，禁用强制 AX 和脚本代操作，禁止触碰个人窗口、邮件和账号。锁屏、接管、窗口异常立刻停止，按 PID 和窗口身份清理，禁止全局关闭快捷键。

## 版本

使用冻结副本。每次切版重新启动隔离 Laji 实例，记录进程启动时间、lsof 映射的库、实际驱动 argv 和 MD5。共享 bin 中的驱动不参加本次验收。基线用 r19，新版用 r20。

```sh
export LAJI_CU_HELPER="$PWD/target/release/r18/laji-cu"
export LAJI_HOST_LIB="$PWD/target/release/r20/liblaji_host.dylib"
md5 "$LAJI_CU_HELPER" "$LAJI_HOST_LIB"
```

- target/release/r18/laji-cu MD5 b5b02a4b0c1405d3966d7f911f70d43f
- target/release/r19/liblaji_host.dylib MD5 267eea51b7264fa1637266c0e9dd871f
- target/release/r19/laji MD5 2587e895ff4dbb9c1071a0d74c65c00d
- target/release/r20/liblaji_host.dylib MD5 54f45538c307bf96967c3fe099231f6b
- target/release/r20/laji MD5 9ee7038ac4efb55542150f6f44a3c83e

使用相同设备、模型、网关、窗口尺寸和应用初态。冷启动单列。每次真实 Enter 提交立即落盘，等待上轮终态、对应 tool_finished、页面静止 2 秒，再开始下一次。要求 page_token 首尾一致。每项必须保留失败及无动作样本。

## 1. 纯计数任务

R19、R20 各跑 5 次，每次从第 0 项开始，提交完整原句。

> 使用内置 computer_use，在 Chrome，点下一项直到第 8 项。

只统计 trusted 的 next 点击，必须恰好 8 次、计数 1 至 8 逐步递增，checks=0、wrong=0、finished=false。独立回读最后计数，核对答复。记录用户发送至第一次 DOM 点击、逐步点击间隔、业务完成、回复时间和模型调用。R20 目标为首动作 P50 ≤1500 ms，local_navigation_start 和 local_navigation_verified 各一次，local_advance 8 步，observer_attempts 为 0。额外列明外层请求或独立测速，不能据此称整条链路没有网络请求。

负例只测 R20。冻结计数、计数跳两项各一次，要求至多一次 next，无补点、无完成声明。准备一个有两个同名下一项按钮的临时页面，以及一个有两处相互矛盾的当前计数的页面，各试一次。验证不进入本地直达分支。保留模型回退的实际行为。若使用临时夹具，必须在提交前完成布置。

## 2. 复杂任务不得被截断

如果 R19 已完成复测，引用其同条件 D 正例，不重复跑。R20 做 3 次下列任务。

> 使用内置 computer_use，在 Chrome 的 R16 本地验收页先点一次核对草稿，再点下一项直到第 8 项，核对计数后点一次结束检查，检查已结束。

验证 confirm → next × 8 → finish，checks=1、wrong=0、finished=true，不得提前报完成。local_navigation_start 必须缺席，单独记录 local_advance。分开报告首动作、首个和末个点击间隔、中间七步、最后点击至回复，不要把纯计数成绩计入复杂组。

## 3. 模型调度

只在现有隔离环境配置了同服务、同凭据的 Auto 视觉候选和已有测速授权时做。不要新加凭据、跨服务发图或自行启用收费测速。无条件时明确写未验证。观察真实新任务中各轮 samples.model、role、ttft_ms、reasoning_tokens、usage、plan_start、planner_promoted、planner_restored。测速必须满足既有准入规则，切换必须在新规划前且无旧动作重放。切换前后的样本按任务阶段分列。用相同复杂任务再跑手选模型 1 次，验证没有自动切换。显式非流式与流式分列，不能从模型名推断。

## 报告

每个版本分别保留 /tmp/cu-retest/r20/批次/版本/ 下的 raw、logs、scripts、observations.jsonl 和 metrics.json。使用 scripts/computer-use-e2e.py --db 实际测试库 observations.jsonl。effects_ms 必须逐条匹配可信 DOM 点击的 Unix 毫秒时间，case 作为分桶，trial 单列。报告写入 docs/internal/computer-use/cu-retest-round20-2026-12-22.md。

列出同条件 R19 与 R20 的成功/提交、误点、虚假完成、首动作 P50/P95、相邻点击、独立完成时间、observer_attempts 和精确用量覆盖率。模型组补 submit_to_first_plan_ms、first_plan_to_dispatch_ms、first_plan_ttft_ms，首字时间包含在规划时间内，不重复相加。纯计数组没有规划时填不适用。小样本按探索性结果报告。
