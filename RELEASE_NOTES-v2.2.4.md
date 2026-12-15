Laji 2.2.4

2.2.4 把「工作区档只能用一个目录」这件事打开了：现在可以临时登记多个工作区外的目录，每个目录单独决定只读还是读写；发出去的消息也能看见当时带的是哪些引用、批注和目录。档位切换不再只是改策略，执行层会同步重算，避免「选了完全权限却仍被沙箱按住」。

## 目录与档位

- **多个工作区外目录**：工作区档下可以临时登记多个目录，逐个选「只读」或「读写」，不用为了一个目录切到完全权限。
- **生效目录区**：原来的「可写目录」改名为「生效目录」，首行固定是当前工作区，只展示、不可操作（不可切模式、不可移除）；手动添加的目录列在下面，可单独切换与移除。
- **档位热切真的生效**：切换档位时执行层 profile 同步重算，只改策略不改 profile 会导致「完全权限」仍被 Seatbelt 以 EPERM 挡在工作区内。
- **shell 作用域跟随目录**：shell 命令的写根按目录档位重算，`ShellScopeGate` 的判定与沙箱 profile 用同一份目录表。
- **Windows 受限令牌**：Windows 侧补上受限令牌沙箱实现，与 macOS Seatbelt、Linux bwrap 对齐。

## 界面

- **已发送消息也显示 chip**：用户消息气泡上方新增一行 chip（引用 → 批注 → 参考目录），顺序与 composer 上方那行完全一致，样式同源；历史记录不可修改，所以这行没有删除键。
- **chip 弹层可切档位**：气泡上那行 chip 的弹层里同样能切「只读 / 读写」，与「生效目录」面板共用一套逻辑。
- **文案与对齐**：「可读 / 可写」改为「只读 / 读写」，模式切换提示同步改成「切换只读 / 读写」；生效目录行里的删除按钮与文字垂直居中对齐。
- **目录标签**：气泡 chip 里的目录名保留末两级，前缀用省略号，与 composer 那行口径一致。

## 提示词

- **结论段规则补全**：排查类回答要求给出带行号的判定链路（按实际命中的顺序），并在结尾给一个可执行的下一步；不再只给一句结论。

## 内部

- 配置侧新增 `workspace_config`，目录登记走配置 RPC 并支持热重载，桌面端、host 与 core 共用同一份目录模型。

## 下载

| 平台 | 文件 | 大小 | 说明 |
| --- | --- | --- | --- |
| Windows (x64) | `Laji Setup 2.2.4.exe` | 242.9 MB | 安装版，推荐，也是自动更新包 |
| Windows (x64) | `Laji-portable.zip` | 291.5 MB | 免安装，解压得 `Laji.exe` |
| macOS (Apple Silicon) | `Laji-2.2.4-arm64.dmg` | 289.8 MB | 拖拽安装，推荐 |
| macOS (Apple Silicon) | `Laji-2.2.4-arm64-mac.zip` | 261.9 MB | 免安装，解压得 `Laji.app`，也是自动更新包 |

Windows 安装包不含内嵌 VSCode 组件，体积比上一版明显更小。

`SHA256SUMS.txt`：

```text
39e6da93bd824e1219e77eb4b267ae9e1a5f53622a759fc6f9bfdd697fbd844b  Laji-2.2.4-arm64-mac.zip
c6a17e66b891ffe9ae339f0239f9d07a80105ce9417b82a13705af19e88cbbcf  Laji-2.2.4-arm64.dmg
64276a70898c150f5e91f4845ebc2386ac903abb51fe7bb8b51ba10524e1a250  Laji.Setup.2.2.4.exe
a69e0131530bcb76e6c092acbcce0ace410d2506bcc52d3991b82cc54dc6b78f  Laji-portable.zip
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

macOS 版从 `https://www.ahatec.com.cn/laji/mac/latest-mac.yml` 检查更新，本版已按该通道产出 `latest-mac.yml`。自签名身份与 2.2.3 一致，从 2.2.3 升级到 2.2.4 应当能走完「检查更新 → 下载 → 重启并安装」；手动下载安装包不影响后续自动更新。

Windows 版从 `https://www.ahatec.com.cn/laji/win/latest.yml` 检查更新，本版已按该通道产出 `latest.yml` 与 `Laji.Setup.2.2.4.exe.blockmap`（差量更新）。安装包由客户端自己下载并静默安装，不经浏览器，所以不会触发 SmartScreen 提示。

**完整改动**：https://github.com/aha-iii/laji/compare/v2.2.3...v2.2.4
