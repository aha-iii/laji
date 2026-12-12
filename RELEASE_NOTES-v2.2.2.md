Laji 2.2.2

Laji 2.2.2 只做一件事：把产品名从「Laji Agent」统一成 **Laji**。装上之后，Dock、任务栏、窗口标题与安装包里看到的名字都是「Laji」；老用户的设置、会话与皮肤原地保留，一个文件都不动。

## 改名范围

- **应用标识**：macOS `CFBundleName` / `CFBundleDisplayName`、Windows 进程名（`Laji.exe`）、窗口标题与启动动画标题统一为 `Laji`。
- **安装与产物**：Windows 默认安装目录改为 `%LOCALAPPDATA%\Programs\Laji`；发版资产改名为 `Laji-2.2.2-arm64.dmg` / `Laji-2.2.2-arm64-mac.zip`。
- **MCP**：OAuth 授权页的标题与客户端名改为 `Laji MCP Client`。

## 保持不变

包名 `laji-agent`、应用 ID `com.nerve.laji.agent`、协议 `laji-agent://` 一律没动 —— 自动更新、协议注册与扩展对接都靠它们，改了会直接断掉老用户的升级链路。

## 升级不丢数据

- 会话、皮肤、本地设置原本存在 `…/Laji Agent`（Windows 是 `%APPDATA%\Laji Agent`）。启动时如果新目录 `…/Laji` 还没建、旧目录在，直接把数据目录指回旧目录，文件一个不动、就地沿用；只有全新安装的用户才落到 `Laji`。
- `~/.laji`（`config.toml`、技能、专家、插件、记忆）本来就与产品名无关，不受影响。
- Windows 上从 2.2.1 升级：安装器会先跑旧版卸载器再装到新目录，桌面上不会出现两个 Laji。

## 下载

| 平台 | 文件 | 大小 | 说明 |
| --- | --- | --- | --- |
| macOS (Apple Silicon) | `Laji-2.2.2-arm64.dmg` | 287.9 MiB | 安装版，拖入「应用程序」，适用于 M 系列芯片 |
| macOS (Apple Silicon) | `Laji-2.2.2-arm64-mac.zip` | 261.2 MiB | 免安装，解压得 `Laji.app` |

本版只发布 macOS（Apple Silicon）。Windows 与 Intel 架构的包随后单独出，届时同步到自动更新源。

`SHA256SUMS.txt`：

```text
6c67b53c0f9244fd10c0e7190f791b1f0b5ac50c211b51a65bdf4d4b90a4102d  Laji-2.2.2-arm64.dmg
2f68c0080cda0a7de0b248064808fbd895a9147541a69a5cc65608f4fc48e188  Laji-2.2.2-arm64-mac.zip
```

## 安装

1. **dmg**：双击打开，把 `Laji.app` 拖进「应用程序」。
2. **zip**：解压后直接运行 `Laji.app`，与安装版内容一致。
3. macOS 版没有 Developer ID 证书、也没做公证，首次打开需要手动放行一次：
   - 右键点 App →「打开」→ 在弹窗里再点「打开」；或
   - `xattr -dr com.apple.quarantine "/Applications/Laji.app"`
4. 首次启动是干净配置：不带开发机的技能、专家、插件与 MCP 服务器。

## 自动更新

macOS 版从 `https://www.ahatec.com.cn/laji/mac/latest-mac.yml` 检查更新，本版已按该通道产出 `latest-mac.yml`；手动下载安装包不影响后续自动更新。

**完整改动**：https://github.com/aha-iii/laji/compare/v2.2.1...v2.2.2
