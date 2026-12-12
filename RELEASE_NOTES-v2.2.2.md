Laji 2.2.2

Laji 2.2.2 把产品名统一成 **Laji**，同时带来这一轮攒下的界面与对话能力：会话可以归档、分叉、整条复制后继续，附件能直接粘贴和拖放，玻璃态皮肤变成内置并可拖放安装，文件面板与产物预览补齐，输入区支持排队发送，另外多了整套浅色主题。改名不影响老用户的设置、会话与皮肤。

## 会话

- **会话归档**：会话可以归档，侧边栏新增「已归档的聊天」页统一查看与恢复。
- **会话分叉**：从任意一条消息开新分支继续，原标题与会话视图都会透传分叉入口；也能整条复制成新会话后接着聊。
- **输入区排队**：运行中继续输入的内容按队列排序发送，不再被打断。
- **滚动与状态条**：会话滚动跟随更稳，右键运行状态条可直接隐藏。

## 附件与预览

- **粘贴与拖放**：剪贴板里的位图直接落盘成附件，拖放粘贴都能进会话。
- **文件面板**：新增文件面板与产物预览，产物不再只能从对话里翻。
- **原型与挂件**：原型/挂件预览块支持完整交互，预览高度按内容量算（不再自我回授抖动），离屏时停掉动画。
- **图片复制**：复制图片不再被 CSP 拦下。

## 外观与皮肤

- **浅色主题**：整套浅色主题落地，面板、输入区与预览窗一起跟进。
- **皮肤包**：玻璃态从外部皮肤包迁为内置皮肤；皮肤包支持拖放与粘贴安装。

## 上下文与技能

- 客户端内置技能目录，专家按技能过滤，技能列表不再依赖服务端下发。

## 修复与杂项

- 原型预览高度自我回授导致的抖动；复制图片被 CSP 阻挡；预览离屏仍在跑动画。
- 构建脚本可指定 npm registry，`dev` 脚本默认走官方源。
- `computer_use` 策略与图标细节调整。

## 更名范围

- **应用标识**：macOS `CFBundleName` / `CFBundleDisplayName`、Windows 进程名（`Laji.exe`）、窗口标题与启动动画标题统一为 `Laji`。
- **安装与产物**：Windows 默认安装目录改为 `%LOCALAPPDATA%\Programs\Laji`；发版资产改名为 `Laji-2.2.2-arm64.dmg` / `Laji-2.2.2-arm64-mac.zip`。
- **MCP**：OAuth 授权页的标题与客户端名改为 `Laji MCP Client`。
- **没改的**：包名 `laji-agent`、应用 ID `com.nerve.laji.agent`、协议 `laji-agent://` 一律没动 —— 自动更新、协议注册与扩展对接都靠它们，改了会直接断掉老用户的升级链路。

## 升级不丢数据

- 会话、皮肤、本地设置原本存在 `…/Laji Agent`（Windows 是 `%APPDATA%\Laji Agent`）。启动时如果新目录 `…/Laji` 还没建、旧目录在，直接把数据目录指回旧目录，文件一个不动、就地沿用；只有全新安装的用户才落到 `Laji`。
- `~/.laji`（`config.toml`、技能、专家、插件、记忆）本来就与产品名无关，不受影响。
- Windows 上从 2.2.1 升级：安装器会先跑旧版卸载器再装到新目录，桌面上不会出现两个 Laji。

## 下载

| 平台 | 文件 | 大小 | 说明 |
| --- | --- | --- | --- |
| macOS (Apple Silicon) | `Laji-2.2.2-arm64.dmg` | 287.9 MiB | 安装版，拖入「应用程序」，适用于 M 系列芯片 |
| macOS (Apple Silicon) | `Laji-2.2.2-arm64-mac.zip` | 261.2 MiB | 免安装，解压得 `Laji.app` |
| Windows (x64) | `Laji.Setup.2.2.2.exe` | 338.9 MiB | 安装版，装到 `%LOCALAPPDATA%\Programs\Laji`；同时作为自动更新包 |
| Windows (x64) | `Laji-portable.zip` | 421.1 MiB | 免安装，解压后运行 `Laji.exe` |

macOS 版只有 Apple Silicon，Intel 架构的包随后单独出。自动更新源上这个安装包的文件名是 `Laji Setup 2.2.2.exe`（`latest.yml` 按不带空格的产物名引用），GitHub 把上传名里的空格规范化成了点号，两者是同一个文件。`https://www.ahatec.com.cn/laji/win/latest.yml` 已产出，2.2.1 及更早的 Windows 用户点「检查更新」即可收到 2.2.2。

`SHA256SUMS.txt`：

```text
6c67b53c0f9244fd10c0e7190f791b1f0b5ac50c211b51a65bdf4d4b90a4102d  Laji-2.2.2-arm64.dmg
2f68c0080cda0a7de0b248064808fbd895a9147541a69a5cc65608f4fc48e188  Laji-2.2.2-arm64-mac.zip
6871b7442c65f83c8d4085304737028f70b01002cf15ed73ae3723bb0f6cf8dc  Laji.Setup.2.2.2.exe
4a7e6d235ac56e682ea8d0c44430c47db6beba8e43b8892f4521545842d96b2f  Laji-portable.zip
```

## 安装

1. **dmg**：双击打开，把 `Laji.app` 拖进「应用程序」。
2. **zip**：解压后直接运行 `Laji.app`，与安装版内容一致。
3. macOS 版没有 Developer ID 证书、也没做公证，首次打开需要手动放行一次：
   - 右键点 App →「打开」→ 在弹窗里再点「打开」；或
   - `xattr -dr com.apple.quarantine "/Applications/Laji.app"`
4. 首次启动是干净配置：不带开发机的技能、专家、插件与 MCP 服务器。

## 自动更新

macOS 版从 `https://www.ahatec.com.cn/laji/mac/latest-mac.yml` 检查更新，Windows 版从 `https://www.ahatec.com.cn/laji/win/latest.yml` 检查更新，本版已按这两条通道分别产出 `latest-mac.yml` 与 `latest.yml`；手动下载安装包不影响后续自动更新。

Windows 从 2.2.1 升级时安装器会先跑旧版卸载器，再装到 `%LOCALAPPDATA%\Programs\Laji`；桌面快捷方式与开始菜单项跟过去，不会留下两份 Laji。

**完整改动**：https://github.com/aha-iii/laji/compare/v2.2.1...v2.2.2
