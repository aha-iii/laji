# Laji Agent v2.2.0

本次发布的主线是**创造模式（Studio）从插件试作并入桌面端**，同时补上流式断流恢复、审批提示窗、终端启动与打包钩子等一批稳定性修复。

## 创造模式（Studio）

- **生成链路成型**：`studio-generate` 统一入口，视频走 `studio-generate-mlx`（本地 MLX 服务），静帧走 `studio-generate-image`，两者共用 `studio-media` 的媒体编解码。
- **按内存预算自动分段**：`studio-budget` 估算单段显存/内存占用，`studio-generate-segment` 在超预算时按阶梯降规格切段，段间用 `studio-segment` 抽尾帧续接。
- **分镜后处理**：`studio-keyframes`（关键帧绘制）、`studio-concat`（多镜头拼接）、`studio-reframe`（重构图）、`studio-ffmpeg`（统一的二进制定位与调用）。
- **队列与结果**：`studio-queue` 串行化生成任务、可暂停/取消，`studio-results` 按镜头索引产物。
- **工程打包**：`project-pack` / `cast-pack` 导入导出工程与角色包，`zip-read` 直接读压缩包内的素材清单。
- **媒体读取**：注册 `studio-media` 自定义协议，渲染层用普通 `<img>` / `<video>` 读工程内媒体，不走 base64。
- **渲染层 StudioV8**：首页、工作台、多面板、AI 面板、Reframe 与弹层；`threads` / `specs` / `store` 管理分镜线程与规格。
- **回归锁**：12 个测试覆盖预算、拼接、生图、关键帧、脚本操作、分段、镜头秒表、分镜预览、线程等（`test/studio-*.test.ts`）。

## 模型层：流式断流恢复

- SSE 解析改为**按事件前缀切分被压进同一行的多个事件**，且只在 JSON 字符串之外切，避免正文里的花括号被误判。
- 连接被对端掐断时，先把解析器里已攒完的正文与工具调用交出去，再以 `stream_cut:` 前缀上报，Loop 据此把这一轮当「半截」处理（续写或重发），而不是整轮判失败。
- 重试预算按 Run 累计，由 `[model.routing].stream_cut_window_secs` 控制（默认 120s，0 关闭）。窗口用尽后允许一次「换模型最后一搏」，之后交给 fallback 链。
- 「已开流但零输出就被掐断」不再二次握手（同一网关再连通常还是被掐），直接作为可重试失败进入 fallback。

## 审批提示窗

- 提示窗与主窗口的审批卡共用 `buildApprovalHarnessModel`，标题、摘要、选项与快捷键一致。
- 尺寸变化按行高重算并强制重绘，避免卡片被裁切；系统弹窗的阴影与圆角交回 CSS，不再由窗口合成器叠加。

## 终端

- node-pty 的 `spawn-helper` 从 npm 包解出时缺失执行位，`posix_spawn` 会以裸的 `posix_spawnp failed` 失败、终端面板只能报一句「终端启动失败」。现在在运行期自修复执行位，并在打包时由 `scripts/after-pack.cjs` 在签名前统一 `chmod`。

## 插件与工作坊

- `plugin-store` 重构：安装记录里的 `contributions` 统一归一化，MCP 贡献可直接转成运行期 entry，重复安装与升级不再产生脏记录。
- 安装任务独立成 store，工作坊视图展示进度与失败原因。

## 桌面手（computer use）

- `laji-tools` 新增 `computer_use`，通过 `laji-cu` helper 操作真实界面；system prompt 的 desktop 段只在 macOS 注册，非 mac 求交后自然为空。
- `laji-cu` 作为 extraResources 进 macOS 包，缺少时打包当场报错，而不是打出「工具装了但没手」的包。

## 造梦（zaomeng）

- 独立窗口：`zaomeng-window` 负责创建与生命周期，`ZaomengApp` + `zaomeng.html` 是独立入口，与主窗口共享 daemon 连接。

## 品牌与侧栏

- 侧栏左上角产品 logo 成为磁贴面板入口；皮肤侧栏或侧栏收起时回落到浮动按钮。

## 界面

- 新增会话上下文面板（`SessionContextSections` / `session-context-model`）。
- 修审批提示窗的卡片 logo：`laji-ui` 里同名规则排在窗口样式之后，把 logo 盖成一块纯蓝方块，现在按卡片作用域提了特异性。
- 造梦磁贴的描述收敛成一行「视频 · 图片 · 分镜生成」。
- 桌面端与编辑器外壳的文件面板、i18n 文案与 favicon 同步。

## 技能包

- 新增一批技能包（前端设计、数据可视化、幻灯片、长文写作、视频脚本、桌面调试等）。
- 清理旧条目：`wsl-go`、`wsl-scripts`、`test-driven-development` 等不再随包分发。

## 打包与安装

- 版本统一到 2.2.0（`Cargo.toml` workspace 版本、`apps/laji-agent/package.json`）。
- `electron-builder.yml` 挂 `afterPack` 钩子；mac 段额外收录 `laji-cu`，并用 `identity: "-"` 做完整的 ad-hoc 签名。
- **没有 Developer ID 证书，也没有公证**，所以首次打开需要手动放行一次：
  - 右键点 App →「打开」→ 在弹窗里再点「打开」；或
  - `xattr -dr com.apple.quarantine "/Applications/Laji Agent.app"`
- 该包未接自动更新源（`NERVE_UPDATE_URL` 是占位），升级请手动下载覆盖。
