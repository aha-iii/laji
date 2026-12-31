# Laji 2.3.1

## CLI 登录和 ACP

- 新增 `laji login` 和 `laji logout`。默认授权 Auto 当前使用的模型，也可以用 `--profile <配置名>` 指定模型。首次登录会创建缺失的默认配置，并保留已有配置。
- 正式安装的桌面端会将已启用模型的可用凭据加密同步给本机 CLI。独立登录优先，退出独立登录后仍可使用桌面端同步的授权。
- Ling 新建 ACP 会话时，默认的 Auto 选择与手动选择 Auto 保持一致。ACP 客户端可在初始化时识别 CLI 登录支持。

## 安装和使用

- **macOS Apple Silicon** 请下载 `Laji-2.3.1-arm64.dmg`，拖入「应用程序」。本版沿用 Laji 自签名证书，未经 Apple 公证。ACP 启动程序为 `/Applications/Laji.app/Contents/Resources/bin/laji`。
- **Windows x64** 请下载 `Laji.Setup.2.3.1.exe`。安装包未经代码签名，SmartScreen 可能提示未知发布者。默认安装后，ACP 启动程序为 `%LOCALAPPDATA%\Programs\Laji\resources\bin\laji.exe`。Windows 包不含本地插件包、示例皮肤和内部测试配置。

在 ACP 客户端中将启动参数设为 `acp`，传输方式选 stdio。若模型尚未授权，请在终端运行 `laji login`，按提示输入 API Key。

[查看从 2.3.0 到 2.3.1 的全部改动](https://github.com/aha-iii/laji/compare/v2.3.0...v2.3.1)
