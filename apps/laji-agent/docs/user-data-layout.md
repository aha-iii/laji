# Laji 本机数据目录（userData）

Windows 一般为 **`%APPDATA%\Laji\User\settings.json`**（与 `app.setName("Laji")` 一致；引擎数据目录另见 `%LOCALAPPDATA%\laji`）。2.2.2 之前这个目录叫 `Laji Agent`，升级时若新目录未建会直接沿旧目录读取（见 `src/main/index.ts` 的 legacy userData 接管）。用户可改动的偏好与会话状态都在该 **settings.json** 里；**不再使用 `state.json`**（旧文件会在启动迁移后删除）。

## `User/settings.json` 结构（version 2）

```json
{
  "version": 2,
  "uiFontSize": "14",
  "theme": "system",
  "...": "其余 DesktopSettings 字段",
  "session": {
    "recentWorkspaces": [],
    "currentWorkspace": null,
    "sessions": {},
    "dismissedTaskKeys": [],
    "panelWidth": null,
    "windowBounds": null
  }
}
```

- **根级字段（除 `version` / `session`）**：设置页里的 **`DesktopSettings`**（外观、对话、运行、模型列表等）。
- **`session`**：以前写在 `state.json` 里的内容（工作区列表、当前工作区、每工作区 session、侧栏隐藏任务、面板宽度、窗口位置）。

API Key 仍在 **`secrets.bin`**，不会进 settings.json。

## 与 `npm run build:win` 的关系

**`build:win` / `dev-windows.ps1` 不会删除或覆盖 `%APPDATA%` 下的 userData**（只同步 `%LOCALAPPDATA%\laji-dev` 源码镜像并重启 Electron）。若重启后设置像被「重置」：

1. 确认编辑的是 **`%APPDATA%\Laji\User\settings.json`**（不是 `%LOCALAPPDATA%\laji` — 那是引擎目录）。从 2.2.1 升级上来的机器，如果 `%APPDATA%\Laji` 不存在而 `%APPDATA%\Laji Agent` 在，实际生效的仍是旧路径。
2. 改完外观/语言后等 toast「已保存」；运行设置页要点 **保存**。
3. 旧版本在界面未从磁盘加载完成前可能把默认偏好写回文件；当前版本在 `settings:set` 会与磁盘合并，且侧栏视图开关在 `settingsReady` 之后才自动落盘。
4. `build:win` 会 **强杀** 开发窗口进程（不一定走 `before-quit`）；单次 `settings:set` 已 `flush()`，正常保存不应丢。

## 迁移

1. 若存在旧版 **`state.json`**（含内嵌 `settings` 或仅 session）→ 合并写入 **`User/settings.json`**，然后删除 `state.json`。
2. 若已有 **`User/settings.json` v1**（只有偏好、无 `session`）且仍有 **`state.json`** → 把 session 合并进 settings，再删 `state.json`。

## 其它路径（不变）

| 路径 | 内容 |
|------|------|
| `secrets.bin` | 加密 API Key |
| `usage.json` | 用量账本 |
| `logs/main.log` | 桌面主进程滚动日志（旧名 `desktop.log` 启动时自动改名） |
| `workbench/` | 内置 scratch 工作区 |
| `timeline-cache/` | 时间线缓存 |

## 不在 userData 里

| 位置 | 内容 |
|------|------|
| `<workspace>/.laji/` | 工作区 Agent 数据（不进索引 / glob）：`memory.md`、`paste/`（粘贴/截图）、`tool-results/`（Side spill 大输出）、`hooks.toml`、`rules/`、`worktrees/` 等 |
| `<workspace>/.laji/rules/*.md` | 工作区用户规则 |
| 全局 `laji/user-rules/` | 全局用户规则 |

旧版 `<workspace>/.nerve/` 若仍存在，引擎仍可能读取其中的 `hooks.toml`、`tool-results/`、`memory.md`；新写入一律落在 `.laji/`。确认无需要的历史文件后可手动删除 `.nerve/`。
