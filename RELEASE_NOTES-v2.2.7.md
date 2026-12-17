Laji 2.2.7

2.2.7 把桌面控制带到了 Windows 并重做桌面执行链路（流式桌面执行 + 桌面观察者 + 控制条），新增 ACP v1 stdio 适配器（`laji acp`，供 T3 Code 等客户端接入），DSML 标记识别覆盖更多竖线变体，建流重试更耐网络抖动，网络类瞬态失败后可以直接点「继续」续跑。

## 桌面控制

- **Windows 桌面驱动**：`builtin:computer_use` 在 Windows 注册，走系统自带的 UI Automation（嵌入 PowerShell / C# 驱动），支持 `run` / `open` / `read` / `write` / `sequence` / `screenshot` / `watch` 等操作。
- **流式桌面执行**：`run` 交给独立轻量流式执行器，每轮只带最新一帧缩略图与紧凑动作日志，边解析动作边执行。
- **桌面观察者**：新增只读视觉观察服务（`desktop-fast` 档），按条件盯屏，有界采样不积累屏幕历史。
- **Chrome 单独守卫**：Chrome 操作有前后台、焦点、窗口绑定校验；检测到用户输入或窗口变化立即中断（`E_INTERRUPTED`）。
- **控制条**：任务进行中可暂停 / 停止当前队列，串行执行、被暂停后不再发出剩余输入。
- **全权档位放开路径边界**：`SandboxPolicy::Unrestricted` 下读写路径不再被工作区范围拦住。
- **时间线摘要**：computer_use 与 pet-hands 调用在时间线上显示中文动作摘要。

## ACP

- **ACP v1 stdio 适配器**：新增 `laji acp` 子命令，供 T3 Code 等客户端按 Agent Client Protocol v1 启动会话。
- **`laji chat` 多轮 REPL**：每轮自动以上一轮为父 Run；`--code` 挂载编码工具。

## 模型与运行时

- **DSML 变体识别**：单/双全角竖线与 ASCII 竖线的 DSML 标记都能识别并过滤，流式展示过滤同步覆盖。
- **建流重试更耐心**：最多尝试次数 3 → 6（指数退避共约 25–30 秒），能扛过短时断网和网关 429/5xx 抖动。
- **待办未完成续催**：执行期仍有 pending / in_progress todo 时催模型继续执行或显式更新 todo，最多 2 次，超限正常收口。
- **子代理轮次上限**：默认 15 → 30。

## 界面

- **瞬态故障可续跑**：断流、超时、429、5xx 等可恢复失败会走「继续」续跑，续上已有工具输出与 todo；鉴权 / 模型配置类硬错不给续跑。
- **wall 预算续跑条**：预算续跑条支持 wall 类型限制的文案。
- **断流错误文案**：`stream_cut` 等断流错误归到断流提示。
- **会话聚合幂等**：任务分组重复聚合不再覆盖最新活动时间与轮次统计。

## 其他

- **移除 vscode-extension**：`apps/vscode-extension` 包从本仓库移除。

## 下载

| 平台 | 文件 | 大小 | 说明 |
| --- | --- | --- | --- |
| macOS (Apple Silicon) | `Laji-2.2.7-arm64.dmg` | 263.4 MB | 拖拽安装，推荐 |
| macOS (Apple Silicon) | `Laji-2.2.7-arm64-mac.zip` | 262.1 MB | 免安装，解压得 `Laji.app`，也是自动更新包 |

Windows 本版未重新打包，沿用 2.2.6 的 Windows 安装包，Windows 自动更新通道不受影响。

`SHA256SUMS.txt`：

```text
e903b59d3d82a3ad615a004408b3c911ab21139f3b5d95826cf26b523f426c1e  Laji-2.2.7-arm64-mac.zip
d0fded3d435d5193677771dd69a945a564ab402577b40b62424fafac1dc45f6c  Laji-2.2.7-arm64.dmg
```

## 安装

1. **macOS dmg**：双击打开，把 `Laji.app` 拖进「应用程序」。
2. **macOS zip**：解压后直接运行 `Laji.app`，与安装版内容一致。
3. macOS 版没有 Developer ID 证书、也没做公证，首次打开需要手动放行一次：
   - 系统设置 → 隐私与安全性 → 底部「仍要打开」；或
   - `xattr -dr com.apple.quarantine "/Applications/Laji.app"`

## 自动更新

macOS 版从 `https://www.ahatec.com.cn/laji/mac/latest-mac.yml` 检查更新，本版已按该通道产出 `latest-mac.yml`。从 2.2.6 升级到 2.2.7 走「检查更新 → 下载 → 重启并安装」；手动下载安装包不影响后续自动更新。

**完整改动**：https://github.com/aha-iii/laji/compare/v2.2.6...v2.2.7
