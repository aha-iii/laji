---
name: nerve-plugin-authoring
description: >-
  Author, install and ship Laji plugins — laji.plugin.toml contributions (tools, apps,
  skills, rules, MCP, presets, hooks), the plugin tool stdin contract, and the market /
  sideload lifecycle. Use when adding a plugin pack or a plugin-provided tool.
---

# Laji 插件 authoring

插件 = 一个目录 + 一份 `laji.plugin.toml`（+ 它声明的贡献文件）。宿主解析清单、把贡献
接进对应子系统；**不改内核**（Run 状态机、审批、Tool 执行器、密钥存储都不动）。

清单解析器：`crates/laji-plugin/src/manifest.rs`（`laji-plugin` crate）。
工具装配：`crates/laji-tools/src/providers/plugin.rs` → `command_tool.rs`。

## 先选机制，再写清单

| 你要的效果 | 用哪个贡献 | 生效状态 |
|---|---|---|
| 给模型一个新工具 | `[[contributions.tools]]` | 生效（需 `plugin` provider，见下） |
| 常驻的桌面进程（宠物、挂件、启动动画） | `[[contributions.apps]]` | 生效，由主进程托管 |
| 教模型一套做法 | `[[contributions.skills]]` | 生效（写进 `.laji/skills/`） |
| 长期约束模型的写法 | `[[contributions.rules]]` | **仅安装**：文件落到 `<config_dir>/rules/`，L0 只读工作区 `.laji/rules/`，目前不注入（要约束就走 `skills` / `prompt_sections`） |
| 接外部服务 | `[[contributions.mcp]]` | 生效（MCP-first，优先于自造协议） |
| 一个可复用的能力组合 | `[[contributions.presets]]` | 生效，`plugin:<id>/<preset>` |
| 静态提示段落 | `[[contributions.prompt_sections]]` | 生效，`slot` 只能是 `extension` |
| 事件回调 / 检索后端 / workbench / context_layers / experts | 同名贡献 | 清单已解析，宿主接入按代码为准（多为 P2） |

Connector 类能力一律 **MCP-first**：能写 `[[contributions.mcp]]` 就不要新造 IPC。

## 最小清单

```toml
# laji.plugin.toml — 放在插件包根目录
[plugin]
id = "com.example.demo"        # 必须含 "."，≤128 字符
name = "Demo Plugin"
version = "1.0.0"              # 必填
min_laji = "0.1.0"
description = "市场列表里的一行说明。"

[permissions]
network = []                   # 安装前展示给用户的 URL 清单

[[contributions.skills]]
path = "skills/demo/SKILL.md"

[[contributions.rules]]
path = "rules/demo.mdc"

[[contributions.mcp]]
name = "demo-server"
transport = "stdio"            # stdio | http
# command = "…"                # stdio 时必填
# url = "https://…"            # http 时必填
```

## 工具贡献：模型怎么调到你的进程

```toml
[[contributions.tools]]
id = "run_demo"                # 模型看到的工具名是 plugin:<plugin.id>:run_demo
description = "一句话说清它做什么、什么时候该用。"   # 模型只靠这句决定用不用
command = "python"             # 相对命令按 PATH 解析；文件路径写绝对路径或 ${plugin}/…
args = ["${plugin}/tool.py"]
kind = "execute"               # read_only | write | execute（默认 execute）
timeout_ms = 20000             # 默认 120000
parameters_schema = { type = "object", properties = { name = { type = "string" } }, required = ["name"] }
```

调用时机（`CommandTool::invoke`）：

- 工作目录 = **插件目录**（不是用户的 workspace）。
- 参数 JSON **同时**走两条路：进程 stdin 写入完整 JSON，环境变量 `NERVE_TOOL_ARGS_JSON` 同值；
  另给 `LAJI_WORKSPACE`（当前 run 的工作区绝对路径）。
- 退出码 `0` = 成功；`!= 0` = 失败。stdout 是给模型的返回内容，stderr 非空时会拼在
  stdout 后面（`--- stderr ---` 分隔），所以不要把噪音打到 stderr。
- 超时按 `timeout_ms`，到点即失败（不会杀整棵树之外的进程，自己保证退出）。

`parameters_schema` 必须是**对象**型 JSON Schema；留空时宿主给 `{"type":"object","properties":{}}`。

### 装配前提（最容易踩的坑）

默认工具 provider 是 `["builtin", "mcp", "index"]`（`crates/laji-core/src/harness.rs`
的 `DEFAULT_TOOL_PROVIDERS`）——**不含 `plugin`**。插件声明了 tools 但模型看不到，
只有下面任一条件成立才装配：

1. 用户配置 `[governance] default_tool_providers = ["builtin","mcp","index","plugin"]`；
2. 或本次 run 用的 preset 的 `tool_providers` 里含 `plugin`。

所以**给插件自带一个 preset** 是最省事的交付方式：

```toml
[[contributions.presets]]
id = "demo"
description = "带 demo 工具的一档能力"
tool_providers = ["builtin", "mcp", "index", "plugin"]
```

装了插件的用户选这个 preset 就有工具，不必手改全局配置。

## Apps 贡献：长驻进程

```toml
[[contributions.apps]]
id = "demo-app"
name = "Demo 常驻"
command = "${env:DEMO_EXE}"     # ${env:NAME} 取环境变量，${plugin} 指插件目录
args = ["-m", "demo"]
workdir = "${plugin}/src"
autostart = true                # 默认 true；false = 需用户手动启动
```

`command` 展开为空时宿主**跳过**该条（不报错、不双开）——多打包变体用这个特性做单选。
长驻进程自己负责单实例：重复启动要么静默退出，要么把参数转给已运行的实例。

## 目录布局与注册表

```text
<config_dir>/plugins-registry.json     # 已安装 + enabled 三态
<config_dir>/plugins/<id>/<version>/   # 安装后的包
<config_dir>/skills/<name>/SKILL.md    # 插件贡献的 skill
<config_dir>/rules/<plugin>--<file>.mdc  # 安装落点；注入侧未接，见下表
```

`<config_dir>` 可用 `LAJI_CONFIG_DIR` / `LAJI_DATA_DIR` 覆盖（`plugins_registry_path()`）。
注册表记录：`{ version, path, installedAt, contributions: { skills, mcp, rules, … } }`。

仓库内置插件在 `packs/plugins/<id>/`，市场索引是 `packs/pluginhub/index.json`
（条目 `install: { type: "bundled" }`）。要上架就加一条市场记录，别只放目录。

## 侧载开发流程

1. 准备 `packs/plugins/<id>/laji.plugin.toml` + 贡献文件。
2. 桌面端「创意工坊」侧载，或 IPC `plugins:installPath`（另有 `plugins:pickInstall` 选目录）。
3. `plugins:enable` → 验证：skill 出现在列表、MCP 写进 config、工具出现在模型的工具表里。
   （`rules` 目前只验证文件落到 `<config_dir>/rules/`，模型侧看不到它。）
4. `plugins:disable` / `plugins:uninstall` → 确认没有幽灵 skill / rule / MCP / 常驻进程。

IPC 全量：`plugins:market`、`plugins:marketPage`、`plugins:list`、`plugins:install`、
`plugins:installPath`、`plugins:pickInstall`、`plugins:enable`、`plugins:disable`、
`plugins:uninstall`、`plugins:runtime`。

## 验收 checklist

- [ ] `id` 稳定 reverse-DNS；`version` semver；`min_laji` 合理
- [ ] `[permissions].network` 与真实外呼一致（安装前要给用户看）
- [ ] `description` 写的是"什么时候用"，不是"这是什么"
- [ ] 工具：stdin / `NERVE_TOOL_ARGS_JSON` 两种入参都试过；失败用非零退出码表达
- [ ] 工具：装配前提那一条确认过（否则模型永远看不到工具）
- [ ] Enable 后贡献可见；Disable 后 MCP 从 config 移除、进程退出
- [ ] Uninstall 后 registry 与磁盘无残留
- [ ] 若新增 `contributions.*` **类型**：先改 manifest spec + 解析器单测

## 禁止

- 为单个插件在内核里加 `if plugin_id == …` 特判——要 generalize 贡献 hook。
- 插件里内嵌 API Key；密钥走环境变量 / 桌面端密钥库。
- 清单里写了字段却假装已生效（宿主没接的一律按"仅解析"标注）。
- 在工具进程里往 stderr 打日志噪音（会被拼进模型读到的返回内容）。
