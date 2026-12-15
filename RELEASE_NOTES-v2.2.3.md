Laji 2.2.3

2.2.3 是一轮把「运行可靠性」和「排版层级」收口的版本：断线重连后中断的运行能自己接着跑，续轮不再丢动态上下文，`@symbol` 定位快了一个量级；界面上收掉了不该有的段间距，该加粗的标题与标签真的加粗，流式结束后阅读位置不再跳动。这一版也是切换到固定自签名身份后的第一次完整升级验证。

## 运行与上下文

- **中断后接着跑**：daemon 重启或客户端断线重连后，卡在「执行中」的运行不会再永远悬空——中断时未落库的消息与工具事件一次性补写，运行状态改判后按设置自动恢复。
- **续轮不再丢上下文**：此前工作区状态没变化时，续轮会跳过「与上轮相同」的动态段，模型看不到当前文件、时间与环境；现在每轮都完整发送。
- **会话续跑**：`continue` 指令展开后仍沿用原运行的工具批次，不会把已经提交的工具调用再执行一遍。

## 工具与检索

- **`@symbol` 更快**：改用受限时长的 ripgrep 找定义行，只返回声明所在路径与行号，不再整库解析。
- **排除目录统一**：`node_modules` / `target` / `dist` / `build` / `.git` / `vendor` 的排除规则由 core 统一供给，检索与工具共用一份。
- **不再莫名没有工具**：分类器没把握时不再把 Code 请求降级成零工具的 Chat——之前「模型一直说没有文件工具」的根因就在这里。现在只有明确的 general / off-repo / explain 信号才允许降级。
- **补全不串文档**：编辑器里切换文档或模型后，行内补全请求立即作废，不会把旧文档的补全塞进新文档。

## 界面与排版

- **间距只留在标题与正文之间**：列表条目与段落之间不再额外撑开，长回答读起来不再松散。
- **字重层级归位**：按「标题 > 标签 > 正文」排开，标题与条目标签真的加粗，正文里不再整句加粗。
- **流式结束不跳动**：Markdown 不再按渲染档位重挂载，改为原地升级，最后一帧不再整块重排，长会话里正在看的位置不会上下跳。
- **更新条更诚实**：区分「安装校验失败」与「签名不兼容」，不再一律误报「下载失败」，并提示手动下载安装。
- **入口精简**：移除应用内的「打开编辑器窗口」与 openCode 入口，右键菜单保留「在 Finder 中显示」。
- **侧栏细节**：不在最近工作区列表里的工作区也能拿到任务元数据；输入区状态时间戳保持单调递增，刷新后排序不再抖动。

## 内部

- 客户端协议类型改为由 proto 生成，`protocol.ts` / `events.ts` 里的手写联合类型让位给生成结果，各端跟随收敛。

## 下载

| 平台 | 文件 | 大小 | 说明 |
| --- | --- | --- | --- |
| macOS (Apple Silicon) | `Laji-2.2.3-arm64.dmg` | 286.6 MiB | 拖拽安装，推荐 |
| macOS (Apple Silicon) | `Laji-2.2.3-arm64-mac.zip` | 261.4 MiB | 免安装，解压得 `Laji.app`，也是自动更新包 |
| Windows (x64) | `Laji.Setup.2.2.3.exe` | 242.7 MiB | 安装版，per-user 装到 `%LOCALAPPDATA%\Programs\Laji`；同时作为自动更新包 |
| Windows (x64) | `Laji-portable.zip` | 291.3 MiB | 免安装，解压后运行 `Laji.exe` |

Windows 包为 Agent 单体包，不内嵌 Laji Code（编辑器），体积比 2.2.2 的合并包小约 96 MiB。

### Windows 首次安装提示

Windows 安装包暂未做代码签名。用浏览器从本页下载后，第一次双击会弹出「**Windows 已保护你的电脑**」——这不是安装包损坏，也不是下载不完整（SHA256 见下方），按三步就能装上：

1. 点弹窗里的「更多信息」（部分系统显示为「更多信息」链接）；
2. 点新出现的「仍要运行」；
3. 按安装向导一路点下去，默认装到 `%LOCALAPPDATA%\Programs\Laji`。

只影响「第一次装」：装好之后，2.2.4 及以后的版本走应用内自动更新，更新包由客户端自己下载并静默安装，不再出现这个提示。如果不想看到弹窗，可以在下载后对该文件右键 → 属性 → 勾选「解除锁定」→ 确定，再双击；或在 PowerShell 里执行 `Unblock-File .\Laji.Setup.2.2.3.exe`。

本版发布 macOS（Apple Silicon）。

`SHA256SUMS.txt`：

```text
895610201421e957941056e68e121e0d23bb9f8690823988fcbc1e2c5c532ecd  Laji-2.2.3-arm64-mac.zip
7d216695de1d5f287974274cd6aaffd767627fff1530366c928101b9b7d086d3  Laji-2.2.3-arm64.dmg
1b83204cf8392a491261ad0b94ee7d58e20a326a976c01675c38727844490019  Laji.Setup.2.2.3.exe
a0e58ee2865e6e873b71b93afdd4818313ee74ac67f9d338bb6eb8a966bb984e  Laji-portable.zip
```

## 安装

1. **macOS dmg**：双击打开，把 `Laji.app` 拖进「应用程序」。
2. **macOS zip**：解压后直接运行 `Laji.app`，与安装版内容一致。
3. **Windows exe**：双击安装，默认装到 `%LOCALAPPDATA%\Programs\Laji`，可选把 laji 加进 PATH。安装包没有 Authenticode 证书，SmartScreen 首次会拦一次：点「更多信息 → 仍要运行」。
4. **Windows zip**：解压后运行 `Laji.exe`，不写注册表、不需要安装。
5. macOS 版没有 Developer ID 证书、也没做公证，首次打开需要手动放行一次：
   - 右键点 App →「打开」→ 在弹窗里再点「打开」；或
   - `xattr -dr com.apple.quarantine "/Applications/Laji.app"`

## 自动更新

macOS 版从 `https://www.ahatec.com.cn/laji/mac/latest-mac.yml` 检查更新，本版已按该通道产出 `latest-mac.yml`（合并 arm64 与 x64）。从 2.2.2 升级到 2.2.3 是自签名身份切换后的第一次真机升级，建议走完「检查更新 → 下载 → 重启并安装」确认 ShipIt 替换成功；手动下载安装包不影响后续自动更新。

Windows 版从 `https://www.ahatec.com.cn/laji/win/latest.yml` 检查更新，本版已按该通道产出 `latest.yml` 与 `Laji Setup 2.2.3.exe.blockmap`（差量更新）。2.2.2 → 2.2.3 的差量包只下载变化部分，比整包小很多。

**完整改动**：https://github.com/aha-iii/laji/compare/v2.2.2...v2.2.3
