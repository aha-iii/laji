Laji 2.2.5

2.2.5 把记忆引擎内嵌进包里（vendor/mens0），召回注入的条目带 `m0:` 短标签、可按条目原位替换；`[Context]` 不再每轮整块重发，只发变化的叶块。技能从单一开关改成按「生效空间」逐个工作区管理，composer 的思考档位换成滑杆，排队中的消息可以直接编辑。

## 记忆

- **内嵌 mens0**：记忆引擎改为随源码编译的 `vendor/mens0`，不再从 git 拉取依赖，记忆读写都在本机完成。
- **条目级标签**：注入文本里每条记忆带 `m0:` + 条目 id 前 8 位，内容更新时按标签原位替换旧版。
- **新来源「记忆整理」**：整合产出的条目归 `reconsolidation` 来源，权重 0.85，注入时归 tentative 区。
- **按工作区撤销**：撤销与延迟裁决限定在当前工作区（`revoke_in_workspace` / `resolve_deferred_in_workspace`）。
- **来源可追溯**：条目记录 `tool_name` / `tool_call_id`，设置页记忆列表的来源标签悬停即可看到。

## 上下文与缓存

- **`[Context]` 叶块复用**：上下文按叶块比对，只重发变化的叶块；续聊时合并新旧上下文，不再每轮整体重发。
- **不再搬去 system**：`[Context]` 回到消息顺序原位，不再作为 Anthropic 的第二条 system。
- **压缩更保守**：后一次读取覆盖旧区间时才折叠旧输出；同一文件的重复只读调用累计到 8 次才折叠。
- **子代理报告 spill 阈值**：32KiB 降到 12KiB。
- **缓存元数据**：usage 表记录缓存是否上报、输入是否为估算、调用类型（迁移 025），并追踪请求前缀的指纹变化以定位缓存断点（不记录 prompt 内容）。
- **工具表排序稳定**：工具定义按名字排序，减少前缀抖动。
- **Chat / Creative 面与 Code 面共用 repo 工具**。

## 技能

- **内置 skill-installer / skill-creator**：在会话里直接装技能、写技能。
- **生效空间**：技能卡片显示每个技能装到了哪几个工作区，「管理」弹层里可搜索工作区、逐个开关，或「全部生效 / 全部取消」。
- **安装范围**：安装对话框改为「全部工作区 / 自选…」两段加一个安装按钮。
- **新装即勾选**：新装的技能自动勾进所有侧栏工作区的 defaultSkills，取消是唯一的关闭方式。

## 界面

- **排队项可编辑**：排队中的消息可以改正文、加减附件。
- **思考档位滑杆**：五档（fast / std / high / deep / max）滑杆选择，档位跟工作区记忆。
- **用户消息保留 Markdown**：粘贴的 markdown 按格式渲染，过长收起并带「显示更多」。
- **引用目录 chip 带模式**：气泡上方的引用目录显示只读 / 读写。
- **侧栏会话按最近活动排序**：取最新一轮 run 的创建时间，运行状态不参与排序。
- **命令面板搜会话内容**：按每轮用户 prompt 搜会话，命中后滚动定位。
- **最小化走系统原生**：点 Dock 图标可切换收起与还原，关闭到托盘仍保留。
- **代码块流式不重挂**：fence 用位置 + 语言做 key。

## 提示词

- **Chat 面角色段**：删掉写死的「不读写仓库」否定句，改为按本轮注入的工具清单描述能力。
- **composer 分两段**：稳定段与随用户输入变化的片段分开产出。

## 下载

| 平台 | 文件 | 大小 | 说明 |
| --- | --- | --- | --- |
| Windows (x64) | `Laji Setup 2.2.5.exe` | 243.1 MB | 安装版，推荐，也是自动更新包 |
| Windows (x64) | `Laji-portable.zip` | 291.8 MB | 免安装，解压得 `Laji.exe` |
| macOS (Apple Silicon) | `Laji-2.2.5-arm64.dmg` | 263.0 MB | 拖拽安装，推荐 |
| macOS (Apple Silicon) | `Laji-2.2.5-arm64-mac.zip` | 261.9 MB | 免安装，解压得 `Laji.app`，也是自动更新包 |

Windows 安装包不含内嵌 VSCode 组件。

`SHA256SUMS.txt`：

```text
8a9441d329f9266e0a3fd9bbe96bc30a2f7dbad83aa510a16b6b4e0eff4c382d  Laji-2.2.5-arm64-mac.zip
40fc2e30f382949bc0ca7d1a2806c38c58a4f07c939f469f885ae4fb06ecde29  Laji-2.2.5-arm64.dmg
c8dfe4baddac6529e3d76d4a0f3826e214697e376b848aac4608386031b3cf90  Laji.Setup.2.2.5.exe
a61b1683aa92f0be80434eb5955ea20ba259db251d571696aacbf62cf20d36b8  Laji-portable.zip
```

## 安装

0. **Windows exe**：双击安装，默认装到 `%LOCALAPPDATA%\Programs\Laji`，可选把 laji 加进 PATH。安装包没做代码签名，SmartScreen 首次会拦一次：点「更多信息 → 仍要运行」。
1. **Windows zip**：解压后运行 `Laji.exe`，不写注册表、不需要安装。
2. **macOS dmg**：双击打开，把 `Laji.app` 拖进「应用程序」。
3. **macOS zip**：解压后直接运行 `Laji.app`，与安装版内容一致。
4. macOS 版没有 Developer ID 证书、也没做公证，首次打开需要手动放行一次：
   - 系统设置 → 隐私与安全性 → 底部「仍要打开」；或
   - `xattr -dr com.apple.quarantine "/Applications/Laji.app"`

## 自动更新

macOS 版从 `https://www.ahatec.com.cn/laji/mac/latest-mac.yml` 检查更新，本版已按该通道产出 `latest-mac.yml`。自签名身份与 2.2.4 一致，从 2.2.4 升级到 2.2.5 应当能走完「检查更新 → 下载 → 重启并安装」；手动下载安装包不影响后续自动更新。

Windows 版从 `https://www.ahatec.com.cn/laji/win/latest.yml` 检查更新，本版已按该通道产出 `latest.yml` 与 `Laji.Setup.2.2.5.exe.blockmap`（差量更新）。安装包由客户端自己下载并静默安装，不经浏览器，所以不会触发 SmartScreen 提示。

**完整改动**：https://github.com/aha-iii/laji/compare/v2.2.4...v2.2.5
