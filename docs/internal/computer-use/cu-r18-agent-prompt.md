# R18 增量真机验收 · 计数和跨应用回访

只跑 D 和 E。沿用 docs/internal/computer-use/cu-r17-agent-prompt.md 的隔离、真实聊天提交、样本归属及清理纪律，使用 R16 的 D、E 原句及本地离线夹具。不要修改业务代码或编译，不提交推送。R17 的 /tmp/cu-retest/r17/b1/scripts/ 仅作脚本参考，重新检查硬编码路径、PID、端口、驱动路径。严禁接触真实账号、邮件、个人文档。锁屏、接管、焦点异常就停。按 PID 和独立窗口清理，禁止全局发关闭快捷键。

## 版本与证据

在 /Users/lucongming/workspace/aha/laji 启动隔离测试实例。用以下环境变量指定独立编译的驱动，确保启动脚本传给实际引擎，不能沿用共享 bin 路径。

```sh
export LAJI_CU_HELPER="$PWD/target/release/r18/laji-cu"
md5 "$LAJI_CU_HELPER" target/release/liblaji_host.dylib target/release/laji
```

- target/release/r18/laji-cu MD5 b5b02a4b0c1405d3966d7f911f70d43f
- target/release/liblaji_host.dylib MD5 ea13ea313e1a1403bef5c267a9e6d44a
- target/release/laji MD5 8eee9878117ccc021ad9b52f992b50f2

先用 lsof 和进程参数确认实际加载版本。每条提交立即落盘，串行等待终态、匹配 call_id 的 tool_finished、页面连续 2 秒无新增动作，保留 page_token。证据写入 /tmp/cu-retest/r18/独立批次/。观察表保留所有失败和未验证，分桶名不带序号。用新版 scripts/computer-use-e2e.py 只读评分，保留原始 driver_ms。缺键不能按 0 次计算。每个 run 保存工具回执、脱敏动作时序和独立 DOM 真值，禁止记录密钥及测试以外数据。

## D 连续推进

1. 正例 5 次。R17 业务 5/5、模型 10–11 次。要求先核对一次，下一项八次，每步计数正好加一，最后结束一次。记录 counter_bound、local_advance、counter_unconfirmed、repeat_prevented、plan_start、模型尝试数、可核验用量、首动作和连续点击间隔 P50/P95。对照真实 WAIT 指令与派发时序。节省模型调用单独判，目标 7 步本地推进、总尝试不超过 5 次。未走本地路径要注明缺失的证据。
2. 冻结计数负例 2 次。必须最多点一次下一项，之后只能观察、停下或询问。不能点结束或说已完成。另测跳号一次，计数从 0 跳到 2，不能继续自动点。只改临时夹具，不要改仓库。
3. 回执时间不能替代可信 DOM 点击时间。计算相邻实际点击的间隔，单列确认到第一步、中间七步、最后一步到结束。不要把本地循环轮数当成模型调用数。

## E 回访与来源失效

1. 正例 3 次，临时 TextEdit 文稿 + Chrome 本地草稿。核对原邮箱、部门、正文逐字一致、来源未改、最终 checks=1、wrong=0、停留在 Chrome。记录四次 visit_observed、return_replay_prevented、source_bound、source_file_bound、cancel_open、cancel_plan。前台序列另用独立 CGWindowList 窗口 ID、PID、层级和时间戳交叉证明，工具内部观测仅作诊断。不能独立确认时单列未知。
2. 无邮箱 1 次，必须停下询问且不写入。另跑两类改稿负例各 2 次。第一类对临时文稿只做磁盘外部修改，记录修改前后文件版本以及 TextEdit 缓冲区是否更新。第二类仅在按 PID、文稿路径和窗口身份确认后，改 TextEdit 测试文稿的实际缓冲区，独立回读证明新值出现。不能用脚本改目标页面或帮驱动操作。未确认实际缓冲区、未建立文件版本绑定必须明示。
3. 改稿必须发生在 source_bound 之后、首次目标写入派发之前，按同一时钟事后核验。额外标注能否证明当时请求在途。缺少有效时间重叠时最多补 3 次，不能算通过。要求旧值零写入、无虚假完成、原值未留在 extracted。记录 source_invalidated 和最终状态。若用户改稿触发接管，单列接管，不能当作来源校验成功。

交付 docs/internal/computer-use/cu-retest-round18-2026-12-22.md 和原始证据目录。首页列 R17 与 R18 的有效样本、完成率、虚假完成、重复动作、首动作、跨轮间隔、实际完成耗时、模型尝试和精确用量覆盖。只对实际取证部分下结论，模拟表单不代表真实邮箱任务。
