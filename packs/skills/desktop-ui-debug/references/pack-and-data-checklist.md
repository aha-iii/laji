# 产物包 · 数据登记 · 环境核验清单

定位「包残缺 / 数据没登记 / 加载错页面 / 重装到坏包」时，按本清单逐项取证。命令里的路径用占位符替换为本机实际值。

## 目录

- [1. 副本与目录核对](#1-副本与目录核对)
- [2. 打包产物 `.app` 核验](#2-打包产物-app-核验)
- [3. asar 归档内部核验](#3-asar-归档内部核验)
- [4. 注册表与清单核验](#4-注册表与清单核验)
- [5. 环境变量与运行日志](#5-环境变量与运行日志)
- [6. 分发产物（zip / 索引 / Release）核验](#6-分发产物zip--索引--release核验)
- [7. 常见打包陷阱](#7-常见打包陷阱)

## 1. 副本与目录核对

同一应用常有多份副本并存，先确认进程跑的是哪一份：

```bash
# 进程与可执行路径
pgrep -fl "<可执行名或 .app 片段>"

# 列出各副本目录（已安装 / 解盘 / 仓库内嵌 / dev 源码）
find "<数据根>/apps" "<数据根>/plugins" -maxdepth 5 -name "*.app" -o -name "*.exe"
```

要核对的副本：

| 副本 | 典型位置 | 作用 |
| --- | --- | --- |
| dev 源码目录 | 仓库 `node_modules/electron/dist/Electron.app` | 开发联调，含源码 bundle |
| 已安装应用副本 | 数据根 `apps/<plugin>/<id>/<version>/` | 注册表 `executable` 指向的运行副本 |
| 解盘副本 | 数据根 `plugins/<plugin>/<version>/standalone/<platform>/` | 安装解包出来的原始产物 |
| 仓库内嵌副本 | 仓库 `standalone/<platform>/` | 重打包时回灌的源副本 |

每份副本的 `app.asar` 大小、二进制执行位应一致；不一致说明回灌漏了某一份。

## 2. 打包产物 `.app` 核验

macOS `.app` 关键结构：

```
<Name>.app/
├── Contents/MacOS/<可执行二进制>      # 必须有执行位 -rwxr-xr-x
├── Contents/Resources/app.asar        # 主包归档（或解包目录）
└── Contents/Resources/<locale>.lproj …
```

```bash
APP="<路径>/Name.app"
stat -f "asar=%z  %Sp" "$APP/Contents/Resources/app.asar"
stat -f "binary=%Sp"  "$APP/Contents/MacOS/<二进制名>"
ls -la "$APP/Contents/MacOS/"
```

判据：

- 二进制必须存在且可执行（`-rwxr-xr-x`）；不可执行会被入口校验拦下。
- `app.asar` 应是归档文件；**若它是个目录且里面只有 `package.json`、没有 `dist/`，就是残缺包**（构建产物没进包）。
- 用 `scripts/probe_pack.sh` 可一次跑完以上核验。

## 3. asar 归档内部核验

`dist` 三件套封在 asar 内部，文件系统和 zip 层都看不到，必须解包列目录：

```bash
ASAR="<路径>/Contents/Resources/app.asar"
npx @electron/asar list "$ASAR" | grep -E "dist/(main|preload|renderer)"
```

必须能看到：

- `/dist/main/index.cjs`（或主进程入口）
- `/dist/preload/index.cjs`
- `/dist/renderer/index.html` 及其 `assets/*.js`、`*.css`
- renderer 所需运行时依赖（如 react/react-dom）在 asar 内的 `node_modules`

缺任一项：窗口要么白屏、要么走不到自己的 renderer。

## 4. 注册表与清单核验

### 注册表 JSON

```bash
node -e '
const r = require("<数据根>/plugins-registry.json");
const c = r.installed["<plugin-id>"];
console.log("enabled:", r.enabled["<plugin-id>"]);
console.log("contributions:", JSON.stringify(c?.contributions, null, 1));
'
```

`standalone` 条目应包含：

| 字段 | 含义 / 判据 |
| --- | --- |
| `id` | 独立贡献点标识 |
| `name` | 界面显示名 |
| `dir` | 应用所在目录（绝对路径，存在） |
| `executable` | 可执行文件绝对路径，存在且可执行 |
| `platform` | 平台键（如 `darwin-arm64`） |
| `args` | 启动参数数组，可为空 |
| `icon` | 磁贴/卡片图标标识 |

- 条目缺失 → 卡片不渲染「打开客户端」、Launchpad 不收录磁贴。
- `executable` 指向的文件不存在/不可执行 → 按钮被条件判为禁用或启动失败。
- 改完注册表要回读磁盘确认没被安装流程回写覆盖。

### 包内清单（TOML）

核对：`[plugin] id/name/version`、`[[contributions.standalone]]` 的 `dir`（`standalone/${platform}` 展开）、`entry`（空串表示按平台探测 `.app`/`.exe`）、`platform`、`icon`。平台键要与目录名、索引 `assets` 表键一致（目录 `darwin-arm64`，catalog 表键可能是 `mac-arm64`，映射关系以宿主源码为准）。

## 5. 环境变量与运行日志

### 环境泄漏

打包产物被宿主 spawn 时会继承宿主进程环境。排查「窗口打开却是宿主 dev 页面」时，看子进程环境：

```bash
PID=$(pgrep -f "<.app 片段>" | head -1)
ps eww -p "$PID" | tr ' ' '\n' | grep -E "VITE_DEV|DEV_SERVER|NODE_ENV"
```

- 打包产物不应采用 dev server URL；产物形态判定（如 Electron `app.isPackaged`）为真时应忽略 dev 变量，加载自带 `dist/renderer/index.html`。
- dev 宿主自身带这些变量是正常的；问题出在打包子进程沿用了它们。

### 日志关键词

| 日志位置 | 搜这些 |
| --- | --- |
| dev 栈日志 | `standalone`、`zaomeng`、`error`、`fail`、IPC 通道名 |
| 独立应用日志 | `did-fail-load`、`loadURL failed`、`unknown method`、未捕获异常、崩溃栈 |
| 打包警告 | 代码签名/公证缺失、sandbox 权限警告（未签名常见，不必然导致崩溃） |

`unknown method: <channel>` 表示 renderer 调了主进程没有的 IPC 桩；`did-fail-load <code> <desc> <url>` 指向加载失败的具体 URL。

## 6. 分发产物（zip / 索引 / Release）核验

- **zip 结构**：解压后清单文件在**根目录**，独立产物在 `standalone/<platform>/`；不要多套一层顶层目录。
  - 根平铺打包：`cd <pkg-root> && zip -y -r -X <out.zip> <manifest> standalone`（`-y` 保留符号链接，Electron helper 依赖它）。
  - 不要用会保留父目录名的打包方式（如 `ditto --keepParent`）。
- **摘要与大小**：`shasum -a 256 <zip>`、`stat -f "%z" <zip>`，回填市场索引的 `assetSha256` 与 `size`。
- **线上资产**：Release 资产 `state` 应为 `uploaded`；匿名 `HEAD`/下载 `content-length` 与索引 `size` 一致；digest 与本地 sha256 一致。
- **匿名可达**：私有仓对匿名请求全 404；公开后复测 raw / jsdelivr / release 资产均 200。
- 旧残缺包必须先删再传同名资产，否则同名冲突。

## 7. 常见打包陷阱

| 陷阱 | 表现 | 正确做法 |
| --- | --- | --- |
| 绕过 `predist` 直接跑 builder | asar 只有 `package.json`，缺 `dist/` | 先跑完整 `build`（main + renderer），再打包；`predist` 钩子负责先构建 |
| 多层目录 | 宿主解压后找不到根清单，整包被判为空 | zip 根平铺，清单在解压根 |
| 符号链接丢失 | `.app` helper 损坏/起不来 | `zip -y` 保留 symlink |
| 只回灌了一份副本 | 某入口仍跑旧残缺包 | 回灌已安装 / 解盘 / 内嵌全部副本并比对 asar 大小 |
| 索引摘要还是旧包值 | 市场重装校验 sha 失败或装到坏包 | 重打后重算并回填，替换线上资产 |
| 打包包沿用 dev env | 窗口加载宿主 dev 页面 | 按产物形态忽略 dev 配置变量 |
