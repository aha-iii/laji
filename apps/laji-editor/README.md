# laji-editor（Workbench 开发预览 + 集成 Agent 右栏）

**发版桌面产品是 [`apps/laji-agent`](../laji-agent/)**（Agent 主窗 + 可选 Editor 子窗）。

本目录用于：

- 独立调试 `@laji/workbench` 全屏布局（`WorkbenchShell`）
- Monaco / 终端 / **右侧 Agent 聊天**（与 agent 同源 `useAgentSession`）

## 命令

```powershell
cd Nerve-agent

# 日常开发 / 发版入口（laji-agent）
npm run dev:win
npm run build:win

# 仅 Workbench 全屏预览（:5175）
npm run dev:workbench -w laji-editor
```
