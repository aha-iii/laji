# 测试明细

## Rust 库测试

|库|初测通过|失败|忽略|排除本机端口限制后的失败|
|---|---:|---:|---:|---:|
|laji-context|126|2|1|2|
|laji-core|216|1|2|0|
|laji-edit|33|0|0|0|
|laji-eval|13|0|0|0|
|laji-expert|6|0|0|0|
|laji-extensions|3|0|0|0|
|laji-host|26|3|0|0|
|laji-intent|33|0|0|0|
|laji-mcp|13|0|0|0|
|laji-media|24|0|0|0|
|laji-memory|51|0|0|0|
|laji-mens0|3|0|0|0|
|laji-model|103|1|0|0|
|laji-orchestration|1|0|0|0|
|laji-planner|1|0|0|0|
|laji-plugin|6|0|0|0|
|laji-policy|28|0|0|0|
|laji-protocol|0|0|0|0|
|laji-rag|7|0|0|0|
|laji-runtime|444|1|0|0|
|laji-security|78|0|0|0|
|laji-store|41|0|0|0|
|laji-subagent|5|0|0|0|
|laji-system-prompt|51|0|0|0|
|laji-tools|119|1|1|0|
|合计|1431|9|4|2|

只对失败的端口测试分组复测。单独执行的 ignored 用例不改写上表。

## 桌面首轮失败文件

以下为沙箱内首次执行时的文件列表，包含装载或钩子失败。带星号的五个文件在沙箱外单独复测共 47 项全过。

- `approval-harness-model.test.ts`  1 条 FAIL 记录
- `engine-sweep.test.ts` ＊  3 条 FAIL 记录
- `ensure-dev-agent-data-dir.test.ts`  2 条 FAIL 记录
- `git-binary.test.ts`  6 条 FAIL 记录
- `git-reword.test.ts`  2 条 FAIL 记录
- `git-tool-window.test.ts`  6 条 FAIL 记录
- `mcp-custom-watch.test.ts` ＊  1 条 FAIL 记录
- `mlx-http.test.ts` ＊  4 条 FAIL 记录
- `nerve-agent-paths.test.ts`  1 条 FAIL 记录
- `pet-desktop-window.test.ts`  2 条 FAIL 记录
- `plugin-manifest.test.ts`  2 条 FAIL 记录
- `plugin-platform.test.ts`  1 条 FAIL 记录
- `plugin-proxy.test.ts` ＊  1 条 FAIL 记录
- `plugin-skin-pack.test.ts`  1 条 FAIL 记录
- `questions-draft-sync.test.ts`  1 条 FAIL 记录
- `runtime-mode.test.ts`  1 条 FAIL 记录
- `session.test.ts`  9 条 FAIL 记录
- `skill-templates.test.ts`  1 条 FAIL 记录
- `state-store.test.ts`  1 条 FAIL 记录
- `state.test.ts`  3 条 FAIL 记录
- `studio-generate.test.ts`  2 条 FAIL 记录
- `studio-script-ops.test.ts`  2 条 FAIL 记录
- `web-bridge-server.test.ts` ＊  3 条 FAIL 记录
- `workspace-add-popover-parity.test.ts`  1 条 FAIL 记录
- `xiaoxiao-pet-manager-manifest.test.ts`  1 条 FAIL 记录

## TypeScript 诊断分布

各个项目配置可能覆盖相同源文件。数字是逐条诊断的计数。

|配置|诊断总数|排名前五的错误码及条数|
|---|---:|---|
|tsconfig.json|236|TS2307 × 58, TS7006 × 50, TS2345 × 35, TS2532 × 10, TS2339 × 9|
|tsconfig.renderer.json|1257|TS18048 × 344, TS2532 × 229, TS2345 × 169, TS2307 × 158, TS2322 × 111|
|tsconfig.check.json|1103|TS18048 × 344, TS2532 × 229, TS2345 × 169, TS2322 × 114, TS2304 × 53|

## 额外选取的集成测试

|文件|通过|失败|忽略|
|---|---:|---:|---:|
|recloud_search_schema.rs|2|0|0|
|fake_server.rs|5|0|0|
|embedded_smoke.rs|7|0|0|
|mode_perm_parity.rs|3|0|0|
|desktop_config.rs|4|0|0|
|desktop_section.rs|2|0|0|
|golden_static_prompt.rs|1|0|0|
|mode_guardrails.rs|12|0|0|
|role_override.rs|7|0|0|
|todos_section.rs|6|0|0|
|builtin_tools.rs|24|0|0|
|compaction_golden.rs|3|0|0|
|harness.rs|3|1|0|
|合计|79|1|0|

除 [实验记录](measurements.md) 列出的两组 eval 外另跑以下命令。

```sh
cargo test --locked --offline --no-fail-fast -p laji-system-prompt -p laji-core -p laji-mcp -p laji-mens0 -p laji-policy -p laji-tools -p laji-security --test desktop_section --test mode_guardrails --test todos_section --test golden_static_prompt --test role_override --test recloud_search_schema --test mode_perm_parity --test embedded_smoke --test desktop_config --test builtin_tools --test fake_server
```
