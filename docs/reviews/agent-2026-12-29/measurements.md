# 实验记录与复现

2026-12-29，macOS 27.2.1 arm64，Rust 1.92.0，Node 22.23.5。工作区基于 `e2aa227`，已有 40 个跟踪文件发生变更及额外未跟踪文件。保留本地改动。源码测试用当前工作树，CLI 实验用**已有** `target/release/laji 2.2.7` 和 `codex-cli 0.178.0`。未重建 release，不能证明制品逐字对应源码。以下命令从仓库根运行。

## 1. 只读 CLI 开销

两个 CLI 交替顺序各预热 1 次、测量 20 次。每次均起新进程，工作区只有同一份 1,200 行 Python 样例，输入固定为 `Reply OK only.`。同一 Python 服务在回环端口即时返回 OK，不调模型，不执行工具。Laji 使用 OpenAI 兼容 Chat Completions，关模型响应缓存和 LLM 记忆抽取。Codex 用自定义 Responses 服务和 ephemeral 模式。两者均用临时主目录且不继承真实凭证。P50 取中位数，P95 取排序后第 19 个样本。服务计时点在读完请求体并解析 JSON 后，包含本机传输及解析。

|条件|CLI|进程耗时 P50 / P95 ms|请求抵达 P50 / P95 ms|请求体中位 B|顶层工具数|工具数组 B|
|---|---|---:|---:|---:|---:|---:|
|原生二进制、逐次新数据目录|Laji|36.14 / 38.14|31.29 / 33.76|43,033|29|18,407|
|同上|Codex|72.55 / 90.79|67.78 / 84.76|41,252|8|16,738|
|常用命令、复用数据目录|Laji|26.85 / 28.39|23.05 / 24.02|44,558|29|18,407|
|同上，含 npm 启动器|Codex|79.47 / 86.27|74.95 / 81.03|41,249|8|16,738|

**如何解读**　原生新目录下 Laji 少用约 36 ms，但请求体大约 4.3%。两者工具协议、启动职责、模型元数据与状态管理都有差异，顶层工具条目数也不等于实际操作数。工具数组按解析后紧凑 JSON 重编码。字节不能直接换成计费 token。第二组复用了目录，Laji 还在累积会话摘要。两组同时改变多个条件，无法单独归因于 Node。没有测云端推理、TTFT、长任务成功率、常驻 daemon、CPU、峰值内存或功耗。小样本 P95 仅用于发现量级差异。

[原始 80 个样本](timings.json) · [双端脚本](compare.py)

```sh
R=docs/reviews/agent-2026-12-29
python3 "$R/compare.py" 20
# 第二个参数为本机安装的原生 codex 可执行文件的绝对路径
python3 "$R/compare.py" 20 "$CODEX_NATIVE"
```

## 2. Laji 单独切换模式

不同批次，按表中顺序运行，各预热 1 次再采 20 次。复用临时数据目录，各模式间可能带入前一批的摘要。命令为 `python3 "$R/modes.py" 20`。[脚本](modes.py) 依次打印进程耗时、服务收到请求时间、请求字节、工具数、消息数、样例行标识出现次数的中位数和 P95。

|参数|进程 P50 / P95 ms|请求体中位 B|工具数|
|---|---:|---:|---:|
|`--chat`|23.24 / 26.64|43,532|40|
|`--read-only`|24.84 / 29.91|44,558|29|
|`--read-only --file example.py`|26.53 / 28.33|57,345|29|
|默认|27.11 / 29.32|59,020|40|

显式文件让请求增加 12,787 字节，只看见 637 次 `FIXTURE_` 标识。该计数包含可能的截断行。另一次独立请求确认 Chat 的 40 个定义中含 read_file、write_file、apply_patch 和 run_terminal，工具数组约 26,665 字节。没有让 Chat 执行这些工具。

## 3. 两个数据一致性探针

**同一轮里读两次**　[cache.py](cache.py) 只对只读模式返回两次相同的 read_file 调用。模拟服务在收到第一次结果后更改临时文件，再让客户端重读。命令为 `python3 "$R/cache.py"`。

|条件|第一次|外部修改后第二次|
|---|---|---|
|默认|OLD_VERSION = 1|引用 call_1，仍为旧版|
|仅关 runtime.session_tool_cache|OLD_VERSION = 1|LATEST_VERSION = 9999999999|

这是功能对照，足以复现该路径的旧读。对照没有禁用 L2。关闭 L1 可临时诊断，长期修复还要覆盖重叠范围、工具剪枝、文件替换与相邻会话。

**补丁计划与落盘之间发生写入**　[patch_race.rs](patch_race.rs) 用 laji-edit 公共 API 构造原始文本，plan 后模拟外部追加 `external=keep`，再 apply。观察为 `apply_ok=true`，文件只剩 `state=agent`，断言失败。探针用独立临时目录并在断言前清理。生产工具调用 plan_and_apply，审批预览另行计算。本实验只证明两次操作间的冲突未被底层拒绝，不推断实际用户丢失文件的频次。

```sh
cargo build --locked -p laji-edit
P=$(mktemp -d)
rustc --edition=2021 "$R/patch_race.rs" -L dependency=target/debug/deps --extern laji_edit=target/debug/liblaji_edit.rlib -o "$P/probe"
"$P/probe"
```

本次直接链接当前测试构建生成的带哈希 rlib。修复前应看到失败，修复后应保留外部追加或拒绝冲突。

## 4. 中文记忆抗干扰实验

使用 [mens0 基准](../../../vendor/mens0/crates/mens0-service/examples/recall_bench.rs) 和[原始题库](../../../vendor/mens0/eval/recall_zh.jsonl)。原始按 12 个场景分库，共 13 个问题。另将条目按原文去重为 42 条，混入同一工作区，问题和期望子串保持不变。每题重建库，按内容哈希决定插入顺序。候选池 32，向量对照为合成字符 n-gram，无真实语义 embedding。

|条件|检索模式|MRR|首位命中|前 K 命中|
|---|---|---:|---:|---:|
|分库 K=3|lexical|0.692|8/13|10/13|
|分库 K=3|合成重排|0.731|8/13|11/13|
|混库 K=3|lexical|0.462|4/13|9/13|
|混库 K=3|合成重排|0.436|4/13|8/13|
|混库 K=8|lexical|0.477|4/13|10/13|
|混库 K=8|合成重排|0.438|4/13|9/13|

MRR 是首个匹配项排名倒数的平均值，未命中记零。混库 K=3 的 lexical 前三未找到后端验证环境、装依赖的命令、提交前检查、协议字段注意事项。把 K 提到 8 只多找对一道，首位不变。**建议先测排序和查询改写，再增加注入量**。降阈值在分库中能提高前三命中，在此混库未见同样改善。期望用子串判分，4 个问题存在多条可匹配记录，小样本且没有负例。它测试 vendored mens0 的 RecallFacade，Laji 有自己的配置映射、覆盖过滤、注入预算及后续模型采纳环节。不能将其当作产品端到端记忆准确率。

```sh
(cd vendor/mens0 && cargo build --offline --locked -p mens0-service --example recall_bench)
python3 "$R/recall.py"
```

## 5. 质量检查

[逐库计数与失败文件](tests.md)。25 个 Rust 库分三批执行，两个应用、全部集成测试和文档测试不在该统计内。首轮 1,431 通过、9 失败、4 忽略。7 项涉及本机监听的失败在允许监听后全过，合并复核为 **1,438 通过、2 失败、4 忽略**。另跑压缩 golden 3/3 和回放 harness 3/4。回放唯一失败项单独重跑三次均失败。额外执行 ignored，两个中文摘要用例失败，macOS Seatbelt 只读内核测试通过，剩一项提示词打印用例未执行。

客户端核心类型检查通过，415 项中初测 413 过，端点文件单测独立复测 9/9，覆盖两项受限失败。桌面初测 193 个文件，166 通过、25 失败、2 跳过。已收集测试 1,547 通过、56 失败、16 跳过，另有 7 条未处理错误。受回环端口或监听影响的 5 个文件复测 47/47，**尚有 20 个文件的失败记录未消除**，包含缺失模块、样例缺失、平台路径假设、Git、会话、设置及工作台断言等。不要从 56 直接减 47，后者含先前通过项和先前未装载项。未在无约束环境重跑桌面全量，未重装依赖。

```sh
bash scripts/check-crate-deps.sh
cargo fmt --all -- --check
cargo test --offline --locked --lib --no-fail-fast -p laji-context -p laji-memory -p laji-policy -p laji-security -p laji-edit -p laji-rag -p laji-store -p laji-subagent -p laji-mens0
cargo test --offline --locked --lib --no-fail-fast -p laji-runtime -p laji-model -p laji-tools -p laji-core -p laji-system-prompt -p laji-intent -p laji-mcp -p laji-planner
cargo test --offline --locked --lib --no-fail-fast -p laji-host -p laji-eval -p laji-orchestration -p laji-expert -p laji-extensions -p laji-plugin -p laji-media -p laji-protocol
cargo test --locked --offline -p laji-eval --test compaction_golden --test harness --no-fail-fast
cargo test -p laji-core --lib session_digest -- --ignored
cargo test -p laji-tools --lib read_only_profile_denies_write_at_kernel -- --ignored
npm run typecheck -w packages/laji-client-core
npm test -w packages/laji-client-core -- --maxWorkers=3
npm run typecheck -w apps/laji-agent
npm test -w apps/laji-agent -- --maxWorkers=3
(cd apps/laji-agent && ../../node_modules/.bin/tsc --noEmit -p tsconfig.renderer.json)
(cd apps/laji-agent && ../../node_modules/.bin/tsc --noEmit -p tsconfig.check.json)
```

依赖方向脚本通过。rustfmt 检查报告 130 个不同文件有差异。Rust 编译有警告，未执行全量 Clippy。桌面 typecheck 的第一段失败会短路第二段，故另外单跑 renderer 和 check。所有类型诊断均基于现有依赖环境。
