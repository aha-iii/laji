# Laji Agent v2.2.1

这一版把「看得见的」体验补齐：文件引用能点、Markdown 直接渲染、原型能在对话里跑起来，创造模式加了视频优化旋钮与逐镜配音，桌面端的面板也搬进了 VS Code。

## 创造模式（Studio）

- **视频优化旋钮**：模型设置里新增采样档、交付档、补帧倍数、放大方式四项，默认全 `auto` 保持旧行为，想接管哪一项就改哪一项。实测 480P 采样 28 s/步、720P 95 s/步；后处理 864×352 只要 12 s，串一次 RealESRGAN 要 220 s 而锐度只高 1%。
- **逐镜台词配音**：新增 `studio:tts`，一句台词合成一次，落成 `配音/<name>.flac`，路径直接喂给拼接阶段的 `dubs` 并与 `parts` 下标对齐。工作台与分镜面板共用同一套「谁在说、有没有声线」判断，预览与出片不再两套逻辑。

## 文件与预览

- 文件引用按当前会话解析成可点击链接；结论里引用文件时给出工作区相对路径。
- Markdown 打开即渲染预览，源码可一键切回。
- 打开文件支持 diff 模式与行区间定位。
- 网页链接与 html 文件在窗口内预览。
- 图片预览支持滚轮缩放、拖动平移、双击复位。
- 支持 `prototype` 围栏，HTML 原型直接在对话里试。

## 对话与界面

- 复制正文或整轮提问时带上附件引用。
- 流式输出时选区不再被重排打断。
- 子智能体的产物折进发起它的那一轮，不再散落在末尾。
- 附件预览上限由 4 MiB 提到 12 MiB，超限图片先降采样而不是直接判超限。

## 模型与上下文

- 首装沿用本机已有模型，去掉 2.0.2 的一次性强重置。
- Anthropic 历史提示缓存、thinking 签名与 OpenAI reasoning 线格式打通。
- 修 CJK 字符预算、压缩缓存、上下文窗口与记忆抽取；存储层开 WAL NORMAL、批量 delta 事件与消息 upsert 优化。

## 安全与运行时

- macOS Seatbelt 沙箱接线，沙箱、DLP/提示守卫与并行钩子加固。
- redact 改按字节扫前缀，中文与 emoji 输出不再 panic。

## VS Code

- 新增 VS Code 扩展包，桌面端的文件、Monaco、终端与 Git 面板搬进编辑器。

## 打包与安装

- 版本统一到 2.2.1（`Cargo.toml` workspace 版本、`apps/laji-agent/package.json`）。
- **没有 Developer ID 证书，也没有公证**，首次打开需要手动放行一次：
  - 右键点 App →「打开」→ 在弹窗里再点「打开」；或
  - `xattr -dr com.apple.quarantine "/Applications/Laji Agent.app"`
- 自动更新源指向 `https://www.ahatec.com.cn/laji/mac`，本版已按该通道产出 `latest-mac.yml`。
