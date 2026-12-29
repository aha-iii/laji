# 评测协议与复现

这次跑的是 [Aider Polyglot](https://aider.chat/2024/12/21/polyglot.html) 的 [Python 完整分组](https://github.com/Aider-AI/polyglot-benchmark/tree/7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f/python/exercises/practice)，占六种语言 225 题中的 34 题。沿用 [Aider 的两次机会](https://aider.chat/docs/benchmarks.html) 和[官方脚本](https://github.com/Aider-AI/aider/blob/main/benchmark/benchmark.py)读取练习说明、模板和独立测试的思路。这里改用两个真实 CLI 和本机独立判分器。提示、工具、运行环境、超时和错误反馈格式都可能影响得分，直接与官方总榜比较会误导读者。

## 每道题如何执行

1. 从各题的 `.meta/config.json` 取出解答、测试和示例文件名。34 题均为单个目标文件。对每一题、每一个 Agent 单独新建临时主目录和工作区，仅复制起始模板。不给测试、示例答案、仓库业务代码或别题历史。题面依次拼接存在的 introduction、instructions 和 instructions.append。首轮统一要求只用标准库、保持接口、直接修改文件、禁止运行命令或编写测试。完整提示见 [bench.py](bench.py)。
2. Laji 通过 `run --yes --file` 附件提交，Pi 通过 `@文件名` 提交。使用各自系统提示和文件工具，不开放终端、网络搜索、MCP 或委派。Laji 的首请求还包含待办和提问工具。该限制适合隔离测量编辑和纠错能力，不能衡量 Agent 自主运行测试的水平。
3. 每轮 CLI 上限 180 秒。提取目标文件后，在另一个新目录中与原始测试一起用 [grade.py](grade.py) 判分。macOS sandbox-exec 限制写入范围和网络访问。pytest 单轮上限 45 秒，退出码为零、有通过项且无跳过项才算通过。汇总再对通过题核对用例数等于官方参考解。评分单位是题，每题权重相同。
4. 首轮失败且 CLI 正常结束时，沿用该题的同一个会话，给出原始 pytest 输出的前 14,000 个字符和统一修正要求。Laji 用 `--continue-last`，Pi 用同一 `--session`。首轮通过即停止。超时取当时落盘文件判分，单列非零退出，不追加机会。累计通过率衡量收到反馈后至多两轮的结果，和两次独立采样有区别。
5. 用 [verify.py](verify.py) 逐份核对解答 SHA-256，在新的测试目录重跑所有轮次，保留[复判记录](replay.json)。原判始终保留。另跑[正反对照](control.json)，34 个官方参考解全过，合计 584 个用例，34 个初始模板均未通过整题。复现脚本从原始压缩包重新提取后，第二次对照结果逐字节一致。公开题可能见于训练数据，不能据此估算未公开问题的通过率。

## 条件与差异

|项目|Laji|Pi|
|---|---|---|
|版本|已有 release 2.2.7|[Pi CLI](https://docs.earendil.com/pi/latest/cli) 1.12.0，Node 22.23.5|
|模型与服务|OpenCode Go / deepseek-v4.1-flash|同一服务和模型，通过本机中转，使用[自定义模型配置](https://docs.earendil.com/pi/latest/models)|
|单次模型请求的输出参数|max_tokens 8192|max_completion_tokens 16384|
|实际首轮可见工具|9 个，含 apply_patch、write_file、edit_files、update_todos、ask_questions|6 个，含 edit、write、read、grep、find、ls|
|会话与配置|独立 HOME、配置和数据目录，关闭记忆提取和归纳|独立 HOME、会话与模型配置，禁用扩展、项目规则和启动联网|
|请求路径|CLI 直接访问模型服务|仅允许访问本机中转，由中转附带已配置的凭据向相同服务发送请求|

两边保留各自的模型适配逻辑。上限是每次请求的限制，单轮可能包含多次模型交互。未统一采样种子或推理预算。Pi 首次联调时中转拒绝了一次运行的本地请求，没有送到模型，修正本地令牌后才开始计分。Laji 先试跑两题，Pi 先试跑一题，成功连通后的这些首次成绩均纳入总表。随后各自用最多两个并发任务、每四题一批，运行时段部分重叠。各题只跑一次，没有挑选最佳样本。

- 耗时取 CLI 子进程墙钟，包含启动、模型、网络、代理和工具，按题累加两轮，排除判分和排队。P95 取排序后第 ⌈0.95n⌉ 个数。不同时间段、代理开销和服务侧负载均会影响延迟。
- Laji 从 CLI 的 metrics 读取本轮累计输入和输出，参考[计数源码](../../../../crates/laji-runtime/src/loop/model.rs)。Pi 累加 assistant message_end 的 usage，输入含缓存读写。两边都可能多次提交相同上下文，不能据此反推账单。比较总量时只用两边均正常退出且计数齐全的同一批题。工具数来自实际日志，可包含失败调用。
- [payload.py](payload.py) 用本地模拟服务逐题响应 OK，独立复测首包长度、工具清单和模板原文是否包含在用户消息中。总字节取 HTTP 请求体，分项取紧凑 JSON 的 UTF-8 长度。各分项中位数不必相加等于总中位数。[edit_probe.py](edit_probe.py) 用固定工具序列比较两条编辑路径，完全离线。两项均不计入真实通过率。
- [summarize.py](summarize.py) 分别对首轮与累计结果统计同题配对，使用双侧精确 McNemar 检验，仅由一方通过的题目提供方向信息。检验是描述性补充。题目并非来自全部软件任务的随机样本，缺少多次独立运行，不能用未检出差异来证明等效。

## 复现步骤

在仓库根目录运行。macOS 27.2.1 arm64，Python 3.12.16，pytest 8.4.2。需要 uv、npm、Node、rg、sandbox-exec 和可用的本地 release。此次二进制 SHA-256 为 `4a5975cc5d6b5babce04ec6bc43176457efb0fffac5c0aa4ad7618bfa5e46024`。使用已有制品，未验证它与当前带改动的源码完全对应。

只复算统计量时无需模型、凭据或下载。可把本目录复制到空目录，运行 `python3 summarize.py`，由 results、control 和 replay 三份 JSON 生成 summary.json 和 scores.csv。汇总文件不含凭据、原始对话或答案正文。逐份重新判题需要保留本次运行目录的 answer 文件，或按下面步骤重跑。

```sh
R=docs/reviews/agent-2026-12-29/polyglot-python
D=$(mktemp -d /private/tmp/laji-bench.XXXXXXXX)
P=$(uv python find 3.12.16)
cp "$R"/*.py "$R/tasks.sha256.json" "$D/"
REV=7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f
curl -fL "https://codeload.github.com/Aider-AI/polyglot-benchmark/zip/$REV" -o "$D/poly.zip"
"$P" "$D/prepare.py" "$D/poly.zip"
uv venv --python "$P" "$D/.venv"
uv pip install --python "$D/.venv/bin/python" pytest==8.4.2
mkdir "$D/pi"
cp "$R/pi-lock.json" "$D/pi/package-lock.json"
cp "$R/pi-package.json" "$D/pi/package.json"
npm ci --prefix "$D/pi" --ignore-scripts --no-audit --no-fund
"$P" "$D/grade.py"
"$P" "$D/payload.py"
"$P" "$D/edit_probe.py"
```

[prepare.py](prepare.py) 按[清单](tasks.sha256.json)验证 280 个题库文件。初次下载使用 main 的 ZIP，归档注释标识上述提交，归档 SHA-256 为 `4ff41738b0df397c1361147525d302c3698a62fc37dc310a902a243d64719072`。直接下载提交版时根目录名可能变化，故校验解压后的文件。

以下两个 CLI 会使用真实模型额度。运行器读取本机 `~/.local/share/laji/config.toml` 中 auto 所选配置，要求对应上述 OpenCode Go 服务、模型及可用的 api_key。Pi 仅接收临时令牌。请在新目录执行，已有 result.json 会被跳过。下列命令顺序运行便于复现，服务负载和并发时序可能与本次不同。

```sh
"$P" "$D/bench.py" --jobs 2
"$P" "$D/pi_run.py" --jobs 2
"$P" "$D/verify.py"
"$P" "$D/edit_probe.py" --replay
"$P" "$D/failures.py"
"$P" "$D/summarize.py"
```
