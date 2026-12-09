# 安全策略（Security Policy）

## 安全模型概览

Laji 作为具备本机终端执行、文件修改、联网及 MCP 调用能力的 AI Agent，采用多层纵深防御：

1. **8 级安全闸门（`laji-security`）**：
   - 不可覆盖的出厂硬拒绝清单（`HardDenyGate`）；
   - Agent 自身配置防篡改保护（`SelfProtectGate`）；
   - 系统/凭据/自启动受保护路径（`ProtectedPathGate`）；
   - Shell 作用域、供应链安装、系统提权、外发数据与删除预算门控。
2. **OS 级沙箱**：
   - **macOS**：`/usr/bin/sandbox-exec`（Seatbelt）限制写范围至工作区及系统临时目录；嵌套沙箱环境下诚实降级并激活 `ShellScopeGate`。
   - **Linux**：`bwrap`（`--die-with-parent`、`--unshare-pid`、`--unshare-ipc` 及受限网络模式 `--unshare-net`）。
   - **Docker 子 Agent**：`--cap-drop=ALL`、`--security-opt=no-new-privileges:true`、PID/内存限额，默认 `--network=none`。
3. **DLP 秘钥脱敏与注入防护**：
   - `laji_security::redact::redact_secrets` 对审计日志及 `run_terminal` / `web_fetch` / `mcp:*` 输出剥离高置信度 API Key、Bearer Token、PEM 私钥与敏感环境变量。
   - `laji_security::prompt_guard` 对外部网络与 MCP 返回内容加注 `<untrusted_external_content>` 数据边界并检测指令劫持信号。
4. **本地 RPC 鉴权**：
   - Unix socket 权限 `0600`；TCP 强制仅绑定回环地址并校验每次启动随机生成的 32 字节 Bearer Token。
5. **SSRF 防护**：`builtin:web_fetch` 拒绝私有 IPv4/IPv6（含 loopback、RFC1918、ULA `fc00::/7`、link-local）。

## 漏洞上报

**请勿在公开 Issue 中直接披露未修复的安全漏洞。**

如发现安全隐患（沙箱逃逸、权限绕过、凭据泄漏、SSRF 或 RCE），请通过 GitHub Security Advisories（Private Vulnerability Reporting）提交报告，并在报告中附上：

- 受影响的 crate / 文件路径与复现步骤；
- 影响范围与预期安全边界；
- 建议的缓解或修复方案（如有）。

我们会在确认后尽快修复并发布安全公告。
