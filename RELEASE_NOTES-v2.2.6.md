Laji 2.2.6

2.2.6 是一次修复为主的版本：统一启动弹窗与 Windows 图标、修复升级后失效的桌面快捷方式、降低 Windows 渲染构建内存峰值，并修正 picker 触发条的对齐。

## 桌面与安装

- **启动弹窗统一**：启动 loading / error 弹窗去掉冗余样式，桌面端与托盘入口外观一致。
- **Windows 图标统一**：安装版与开发模式使用同一套图标资源。
- **升级快捷方式修复**：升级后桌面 / 开始菜单里失效的 Laji 快捷方式，安装脚本会在安装时自动重建（`repair-laji-links`）。

## 构建与工具

- **Windows 渲染构建内存峰值降低**：Monaco 语言加载器拆分，渲染构建不再一次性装载全部语言。
- **Windows 受限令牌构建修复**：补 `SystemServices` 导入与退出码类型，受限沙箱编译通过。

## 界面

- **picker 触发条对齐**：触发条改基线对齐，图形件单独垂直居中。

## 下载

| 平台 | 文件 | 大小 | 说明 |
| --- | --- | --- | --- |
| macOS (Apple Silicon) | `Laji-2.2.6-arm64.dmg` | 263.0 MB | 拖拽安装，推荐 |
| macOS (Apple Silicon) | `Laji-2.2.6-arm64-mac.zip` | 261.9 MB | 免安装，解压得 `Laji.app`，也是自动更新包 |

Windows 本版未重新打包，2.2.5 的 Windows 安装包仍然可用，且 Windows 自动更新通道不受影响。

`SHA256SUMS.txt`：

```text
b0cd27ac0ae6e5fd16034679fbe1c53c44d3d88b90a0b8e1bd1679941b6c5d77  Laji-2.2.6-arm64-mac.zip
bbc008b05f613544e05088bdf243b5a976fa234a09bddc3eb7f6d04bbac01468  Laji-2.2.6-arm64.dmg
```

## 安装

1. **macOS dmg**：双击打开，把 `Laji.app` 拖进「应用程序」。
2. **macOS zip**：解压后直接运行 `Laji.app`，与安装版内容一致。
3. macOS 版没有 Developer ID 证书、也没做公证，首次打开需要手动放行一次：
   - 系统设置 → 隐私与安全性 → 底部「仍要打开」；或
   - `xattr -dr com.apple.quarantine "/Applications/Laji.app"`

## 自动更新

macOS 版从 `https://www.ahatec.com.cn/laji/mac/latest-mac.yml` 检查更新，本版已按该通道产出 `latest-mac.yml`。从 2.2.5 升级到 2.2.6 走「检查更新 → 下载 → 重启并安装」；手动下载安装包不影响后续自动更新。

**完整改动**：https://github.com/aha-iii/laji/compare/v2.2.5...v2.2.6
