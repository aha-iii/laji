# Laji 源码走查与实现质量

[总评](README.md) · [实验](measurements.md) · [同行对照](comparison.md)

## 1. 一次任务如何穿过系统

```text
CLI / ACP / 桌面客户端
  → 进程内 Host 或 daemon 端点 → RunExecutor → 单轮入口与意图路由
  → 能力集合、审批模式、专家与预算 → 检索与记忆 → PromptEnvelope
  → ModelClient 流式响应 → 工具计划 → 策略与审批 → 串行或只读批次
  → 工具结果、压缩与下一轮 → 终态、检查点、记忆维护
       ↘ RunEventWriter → SQLite + 广播 → 客户端状态归并
```

**实现质量单独给 6.4/10**，取下列五项等权。该分用于安排工程整改，不再叠加进七款总分。其他产品未接受同深度测试，无法给出可比的整体源码质量分。

|质量项目|分数|判断依据|
|---|---:|---|
|分层和可替换性|8|Port、装配层和具体适配器分离，依赖方向检查通过。部分约束仍引用已退出工作区的 index。|
|可读性和局部修改成本|6|分层细，但主循环、桌面会话和共享配置是大型变更集中点。|
|一致性和错误处理|6|有回滚、隔离和看门狗，实测会话旧读和补丁外部写入丢失。|
|可测试性|8|有 mock、工具级测试、回放与压缩 golden，能重现大量边界条件。|
|发布可复现性|4|格式、类型、技能选择、跨目录回放及多项桌面测试未通过。|

### 证据范围

[Cargo workspace](../../../Cargo.toml) 为 25 个库与两个应用。工作树 `crates/` 下 517 个 Rust 文件共 136,614 行，包含测试、注释和退出 workspace 的 index。桌面 `apps/laji-agent/src` 下 480 个 TS/TSX 文件 162,097 行。客户端核心 71 个 TS/TSX 文件 16,950 行。行数只用于识别修改范围。评审抽查关键路径，并未逐行人工读完全部代码，也没有评估素材、所有插件或线上服务。

## 2. 实现检查清单

下表分数表示该机制的实现成熟度及本次能验证的质量，行间有交叉，不作为第二份总分。文件路径和行号对应评审时工作树。**实测**含测试或专门探针，**静态**表示源代码行为或由此推断的风险。

### 宿主、协议与控制流

|机制|/10|代码证据与判断|
|---|---:|---|
|Host 装配|8|[boot.rs 261–342](../../../crates/laji-host/src/boot.rs#L261) 将存储、缓存、记忆、扩展与沙箱注入执行器。CLI 支持进程内运行，架构文档把所有客户端概括为 gRPC 有偏差。|
|传输与认证|8|[lifecycle.rs](../../../crates/laji-host/src/lifecycle.rs) 有本机端点占用、过期清理与 TCP token 验证。生命周期复测 5/5。Windows 管道未实机核验。|
|协议演进|8|[build.rs](../../../crates/laji-protocol/build.rs) 使用 vendored protoc，监测三份 proto。客户端 core 的协议生成检查通过。建议把事件版本兼容加入桌面测试。|
|事件与命令|8|[events.rs](../../../crates/laji-runtime/src/events.rs) 持久化、广播和订阅分开，取消与审批走控制入口。需验断线重订、缺失序号和终态幂等。|
|主循环可维护性|5|[engine.rs 103–2298](../../../crates/laji-runtime/src/loop/engine.rs#L103) 单个实现约 2,200 行，含局部工具装配宏、模型回退、用户交互及退出条件。拆为准备、流消费、调用调度、完成判定，先固定事件序列。|
|故障检测|8|[watchdog.rs](../../../crates/laji-runtime/src/watchdog.rs) 独立 OS 线程避免依赖同一 Tokio 池。默认起始 120 秒、无进展 1,800 秒，面向交互建议更早展示阶段和等待原因。|
|工具调度|8|[engine.rs 2041](../../../crates/laji-runtime/src/loop/engine.rs#L2041) 与 [tool_exec.rs 558](../../../crates/laji-runtime/src/loop/tool_exec.rs#L558) 对连续可并行只读调用分批处理，默认并行度 2、并发 Run 4。应实测慢工具阻塞及取消尾延迟。|
|死循环抑制|7|[repeat_guard.rs 23–51](../../../crates/laji-runtime/src/loop/repeat_guard.rs#L23) 规范化 JSON，第五次相同签名拦截。长任务中内容更新后合法重试也可能同签名，需要结合状态变化。|
|子任务管理|8|[subagent.rs 261–338](../../../crates/laji-runtime/src/subagent.rs#L261) 有预算、深度、分离任务限制与父子控制。默认深度 2、子任务 30 轮、200 次工具、600 秒、每父最多 4 个分离任务。|
|子任务隔离|8|[subagent.rs 531–601](../../../crates/laji-runtime/src/subagent.rs#L531) 支持 worktree、fork 等选项，创建和移除测试通过。worktree 隔离文件改动，不覆盖进程、网络成本和合并冲突。|

### 检索、指令与上下文

|机制|/10|代码证据与判断|
|---|---:|---|
|规则入口|6|[rules.rs](../../../crates/laji-context/src/rules.rs) 仅加载项目 .laji/rules，测试明确忽略 AGENTS.md。跨工具项目迁移要显示规则来源，若支持兼容读取须明确优先级和信任范围。|
|技能选择|4|[lib.rs 456–505](../../../crates/laji-context/src/lib.rs#L456) 按规则预算的四分之一取上限。[skills.rs 74、130–201](../../../crates/laji-context/src/skills.rs#L130) 保留内置项，按名称排，逐行按字节扣费，超限就停止。两个 writing-plans 测试失败，输出可见内置项和截断标记。应先为允许的点名项保留最小条目，统一字符单位。|
|默认检索|6|[config.rs 1621–1688](../../../crates/laji-core/src/config.rs#L1621) 默认 Lazy，repo_map_tokens、snippets_tokens、snippet_count 均为 0。旧 index 目录存在，但工作区不构建它。优点是开仓无索引等待，缺口是陌生概念定位。|
|符号候选|7|[symbols.rs 12–60](../../../crates/laji-rag/src/symbols.rs#L12) 显式符号提取末级标识，rg 匹配声明，上限 8 个符号、每个 3 处、800 ms。重名、别名和动态派发需读文件验证。|
|IDE 语义查询|7|[lsp_symbol.rs](../../../crates/laji-tools/src/lsp_symbol.rs) 支持定义和引用，要求 IDE 桥，最多 24 处，桥不可用提示用 grep。缺失桥接时不要宣称有全仓语义导航。|
|预检索后端|5|[pipeline.rs 190–265](../../../crates/laji-rag/src/pipeline.rs#L190) L3 为 web、doc 和插件，无内置代码后端。[doc.rs](../../../crates/laji-rag/src/backends/doc.rs) 是占位。后端逐个 await，慢源可能消费整个外层预算。|
|分层预算|7|[budget.rs 7–86](../../../crates/laji-context/src/budget.rs#L7) 按 4 字符/token 折算。配置总量 12,000，规则 2,000、记忆 1,000、会话 1,500、附件总量 10,000、单文件 3,000、选区 4,000。这些是上限，不能相加当作窗口长度。中文和工具 JSON 应单独校准。|
|前缀稳定|9|[envelope.rs 1–96](../../../crates/laji-context/src/envelope.rs#L1) 分 system、动态上下文和尾部任务状态，保留已有前缀并支持细粒度变化。实测未使用真实厂商 KV 缓存，不报命中率。|
|压力估算|8|[meter.rs 150–186](../../../crates/laji-context/src/meter.rs#L150) 有供应商基线时叠加尾部估计，无基线退回消息估计，含图像。首次工具定义和供应商封装的成本需要用真实 usage 校准。|
|压缩触发|8|[config.rs 1649–1672](../../../crates/laji-core/src/config.rs#L1649) 默认压力比 0.80、保留最近 6 轮、摘要 2,000，启用旧读折叠和溢出处理。异步压缩、里程碑压缩默认关闭。阈值取决于有效窗口。|
|重复读取折叠|8|[stale_read.rs](../../../crates/laji-runtime/src/compaction/stale_read.rs) 较新成功读取覆盖旧页才折叠。历史瘦身与磁盘数据新鲜度是两件独立的事。|
|摘要恢复|9|[pipeline.rs 258–365](../../../crates/laji-runtime/src/compaction/pipeline.rs#L258) 验证摘要，空、失败或不可信时机械回退，保留原任务和原文入口，检查净节省。两次压缩 golden 通过。大段 clone 和序列化的峰值内存尚待测量。|
|中文摘要|5|[session_digest.rs 1243、1287](../../../crates/laji-core/src/session_digest.rs#L1243) 手工运行两项忽略测试均失败。引用表格混入结论，“结论性判断”被截成“性判断”。建议 Markdown 结构解析加标题边界。|

### 记忆的读写全链路

|机制|/10|代码证据与判断|
|---|---:|---|
|存储选择|8|[boot.rs 427–449](../../../crates/laji-host/src/boot.rs#L427) 默认 mens0 embedded，legacy 才直接对 state.db 的记忆表设门控。区分结构化存储、Markdown 导出和会话历史。|
|抽取范围|8|[memory_service.rs 25–88](../../../crates/laji-runtime/src/memory_service.rs#L25) 终态维护限根 Run，后台启动，降低子任务噪声。短寿命 CLI 退出前应验证后台写入是否完成。|
|合成消息过滤|8|[prompt_markers.rs](../../../crates/laji-core/src/prompt_markers.rs) 标记摘要、上下文和任务状态。[memory_extract.rs 106–152](../../../crates/laji-runtime/src/memory_extract.rs#L106) 组装抽取文本。建议继续用显式来源字段减少对文本前缀的依赖。|
|抽取回退|6|[ingest.rs 34–62](../../../vendor/mens0/crates/mens0-service/src/ingest.rs#L34) 在准入前记录候选数。[memory_service.rs 212–248](../../../crates/laji-runtime/src/memory_service.rs#L212) 候选数为零才尝试 LLM。全部拒绝但候选非零时不会进入该回退。需区分拒绝、冲突、重复和有效写入，避免无意重复发送文本。|
|事实纠错|8|[write_pipeline.rs 15–61](../../../vendor/mens0/crates/mens0-service/src/write_pipeline.rs#L15) 有强化、替换、暂缓和用户确认保护。[store.rs 103](../../../crates/laji-mens0/src/store.rs#L103) 可裁决暂缓项。写入前会列出活动事实，需测大库写放大。|
|检索默认值|7|[config.rs 1570–1612](../../../crates/laji-core/src/config.rs#L1570) 默认 K=8、最低分 0.10，画像和 LLM 归纳默认关，召回 embedding URL 与模型为空。不能因存在 hybrid 配置便假定已使用真实语义模型。|
|注入优先级|8|[store.rs 395–428](../../../crates/laji-mens0/src/store.rs#L395) 先用事实预算，剩余空间追加 episode、skill hint，并传入覆盖信息。需记录命中却未注入的原因。|
|超时降级|8|[pipeline.rs 125–157](../../../crates/laji-rag/src/pipeline.rs#L125) 召回超时有记录并尝试 2 秒 pinned 回退。仍应验证共享起始截止时间下有多少回退真正到达模型。|
|排序质量|6|[混库实验](measurements.md) 首条命中 4/13。单纯加大 K 没有改善第一条。应补负例、过期事实、同名跨项目、用户纠正和删除后不再召回。|
|可审计性|7|[config.rs 3026](../../../crates/laji-core/src/config.rs#L3026) memory_ops_log 默认真，模型交互日志随 debug 断言开关。[store.rs 431–449](../../../crates/laji-mens0/src/store.rs#L431) 含叙述预览、标题和文件名。建议显式说明保存范围、清理周期和删除传播。|

### 模型、缓存、编辑与安全

|机制|/10|代码证据与判断|
|---|---:|---|
|模型传输|8|[lib.rs 100–112、236](../../../crates/laji-model/src/lib.rs#L100) 区分连接和总超时，[retry.rs](../../../crates/laji-model/src/retry.rs) 默认最多 6 次、基础 800 ms，加抖动并处理 Retry-After。需统一重试、回退和 Run 总预算。|
|流式工具调用|8|[openai.rs 816–864](../../../crates/laji-model/src/openai.rs#L816) 对缺失 ID 和参数截断有处理。[engine.rs 1667–1732](../../../crates/laji-runtime/src/loop/engine.rs#L1667) 有续接。建议按适配器验证断流后写操作不会重复执行。|
|模型响应缓存|7|[model_cache.rs 38–54](../../../crates/laji-runtime/src/model_cache.rs#L38) 要求无工具且温度明确为零。Chat 实测有工具，因此不满足该条件。独立于供应商前缀缓存。|
|Chat 约定|4|[CLI 第 65 行](../../../apps/laji/src/main.rs#L65) 声称零工具，[run_capabilities.rs 218、366](../../../crates/laji-runtime/src/run_capabilities.rs#L218) 明确保留仓库工具且有正向测试。应统一帮助、界面和真实权限预期。|
|L1 与 L2|4|[tool_exec.rs 328–369](../../../crates/laji-runtime/src/loop/tool_exec.rs#L328) 先命中会话及重叠读，后检查 [L2 元数据](../../../crates/laji-runtime/src/read_content_cache.rs#L1)。外部改写后引用旧结果已复现。两层与重叠区间应共享版本。|
|缓存容量|5|[session_tool_cache.rs 168–214](../../../crates/laji-runtime/src/session_tool_cache.rs#L168) 默认每会话 512，写入时扫共享表，取第一个匹配的 HashMap 键无法保证注释声称的 FIFO。会话根逐级 get_run。建议按会话分桶、字节上限、根 ID 持久化。|
|MCP 副作用|4|[hub.rs 182](../../../crates/laji-mcp/src/hub.rs#L182) 默认 Execute，[tool.rs 30–59](../../../crates/laji-mcp/src/tool.rs#L30) 处理可信只读注解。[session_tool_cache.rs 220–252](../../../crates/laji-runtime/src/session_tool_cache.rs#L220) 排除 Write 后仍以 mcp: 前缀接受 Execute。静态风险为重复调用返回旧成功，未对真实外部服务操作。|
|编辑算法|8|[patchset.rs 547–588](../../../crates/laji-edit/src/patchset.rs#L547) 精确替换、模糊定位、歧义提示和预览。33 项 edit 测试通过。模糊匹配需展示实际命中行。|
|写一致性|4|[patchset.rs 590–689](../../../crates/laji-edit/src/patchset.rs#L590) 快照、逐文件写入和失败回滚。单文件原子替换无法解决并发冲突。[探针](patch_race.rs) 证实 plan 后追加内容丢失。|
|恢复|8|[restore.rs](../../../crates/laji-edit/src/restore.rs) 恢复前可保留 undo checkpoint。多文件失败回滚有单独失败列表，不能承诺进程崩溃时所有文件原子切换。|
|安全治理|8|[engine.rs 45–82](../../../crates/laji-security/src/engine.rs#L45) 有硬拒、自保护、路径、Shell、供应链、系统操作、出网和删除预算八类门控。policy 28、security 78 项通过。测试结果不构成对所有路径的安全保证。|
|执行隔离|7|[config.rs 372](../../../crates/laji-core/src/config.rs#L372) 默认 Linux bwrap、macOS Seatbelt、其余 docker_exec。[sandbox/mod.rs 84](../../../crates/laji-tools/src/sandbox/mod.rs#L84) 不可用时可退到策略层。macOS 只读内核测试通过。需 UI 明示实际隔离能力，独立 MCP 服务另行管理。|
|持久化|7|[store/lib.rs 140–183、1125](../../../crates/laji-store/src/lib.rs#L140) WAL、NORMAL、5 秒 busy_timeout，单连接 Mutex 和分页。单连接仍串行，排队热点是待测假设。|
|电脑操作|7|[verification.rs 149–169](../../../crates/laji-runtime/src/desktop/verification.rs#L149) 跟踪动作和界面证据，[completion.rs 9–72](../../../crates/laji-runtime/src/desktop/completion.rs#L9) 依赖中英文动词和否定词判断。离线测试有价值，未操控真实应用验证任务成功率。|
|回放契约|5|[replay.rs 97–145](../../../crates/laji-eval/src/replay.rs#L97) 动态消息依赖标题和紧邻的路径行归一化，system 内容不参与，工具只看首行。换临时目录严格回放稳定失败。建议记录结构化分段差异，保留对真实工作区变化的检测。|
|桌面端契约|4|[renderer 配置 22](../../../apps/laji-agent/tsconfig.renderer.json#L22) 指向当前不存在的 vscode-extension/webview/src。[check 配置 8](../../../apps/laji-agent/tsconfig.check.json#L8) 与 [Vitest](../../../apps/laji-agent/vitest.config.mts) 指向 UI 包。替代配置消除该别名的 141 条找不到模块诊断，仍有 1,103 条其他诊断。|
|前端可维护性|5|[session.ts](../../../apps/laji-agent/src/main/session.ts) 5,997 行、[App.tsx](../../../apps/laji-agent/src/renderer/App.tsx) 3,704 行。桌面错误覆盖会话切换、历史回放、审批卡、设置和平台路径。应按状态迁移拆分并复用 client-core reducer。|

## 3. 本次未覆盖的边界

尚未实测 Windows 与 Linux 实际沙箱、远端插件、真实模型回退、跨设备同步、长期隐私删除、多人并发编辑冲突发生率和全平台安装。桌面源码已有用户改动，无法把当前失败归因到特定提交。没有以本机真实聊天或记忆库做实验。
