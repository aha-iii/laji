# Laji 2.3.0

## ACP 会话设置

在 T3 Code 等支持 ACP v1 会话配置的客户端中，现在可以直接切换 Laji 模型。新会话默认使用自动路由，模型列表来自本机的 Laji 配置。

- 选择支持思考强度设置的模型后，可选默认、低或高。切换模型时，思考强度会恢复默认值。
- 正在执行任务时，请等本轮结束再修改设置。不同会话的选择互相独立。

将 Laji 拖入「应用程序」后，在 ACP 客户端中填写以下启动命令，传输方式选 stdio。

```sh
/Applications/Laji.app/Contents/Resources/bin/laji acp
```

## 其他更新

- 根据首轮文字和图片自动生成会话标题。
- 更新电脑操作和审批交互，改进跨会话文件校验。

## macOS 安装

Apple Silicon 用户请下载 `Laji-2.3.0-arm64.dmg`。本版沿用 Laji 自签名证书，未经 Apple 公证。首次启动如遇系统提示，请确认下载来源和 SHA-256，再到「系统设置 → 隐私与安全性」选择「仍要打开」。

[查看从 2.2.7 到 2.3.0 的全部改动](https://github.com/aha-iii/laji/compare/v2.2.7...v2.3.0)
