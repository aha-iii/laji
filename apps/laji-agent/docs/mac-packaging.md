# macOS 打包与自签名发布手册

本文整理 Laji Agent（`apps/laji-agent`）当前的 macOS 打包策略、自签名证书与密钥管理、产物清单及自动更新注意事项。

---

## 1. 当前打包策略

| 配置项 | 当前约定 | 说明 |
| :--- | :--- | :--- |
| 架构 | `--both`（`arm64` + `x64`） | 一次构建同时产出 Apple Silicon 与 Intel 两套包，并合并成一份 `latest-mac.yml` |
| 内嵌 Code | **不带** `--with-code` | 只打包 Laji Agent 本体，跳过 `stage-code-mac.sh` |
| 版本号 | `2.2.2`（`apps/laji-agent/package.json`） | 当前重打保持 `2.2.2` 不变；下次发版验证自动更新时升到 `2.2.3` |
| 签名身份 | 固定自签名证书 `Laji Agent Self-Signed` | 取代 ad-hoc（`-`），让跨版本 DR 保持在 `identifier + certificate leaf` |
| 更新源 | `https://www.ahatec.com.cn/laji/mac` | 由 `NERVE_UPDATE_URL` + `/${os}` 拼出，构建时写入 `app-update.yml` |
| 应用标识 | `com.nerve.laji.agent` | `productName: Laji` |

---

## 2. 证书与密钥管理

### 2.1 生成与目录说明

运行以下脚本创建（或复用）固定自签名身份：

```bash
bash scripts/pack/mac-sign-identity.sh
```

脚本会在 `~/laji-certs/` 下生成以下文件（**私钥和密码不要提交到 Git 仓库**）：

| 文件路径 | 作用 | 是否需要备份 |
| :--- | :--- | :--- |
| `~/laji-certs/laji-selfsigned.crt` | 自签名公钥证书（CN=`Laji Agent Self-Signed`，有效期 10 年，至 `2036-12-10`） | 建议一起备份 |
| `~/laji-certs/laji-selfsigned.key` | 证书私钥（权限 `0600`） | **必须备份** |
| `~/laji-certs/laji-selfsigned.p12` | 打包好的证书 + 私钥（迁移打包机用） | **必须备份** |
| `~/laji-certs/pass.txt` | `laji-selfsigned.p12` 的导出密码（权限 `0600`） | **必须备份** |
| `~/laji-certs/sign.keychain-db` | 专用签名钥匙串（避免依赖登录钥匙串解锁，方便脚本/SSH 构建） | 可从 `.p12` + `pass.txt` 重建 |
| `~/laji-certs/keychain-pass.txt` | 专用签名钥匙串密码（权限 `0600`） | 随钥匙串保留 |

此外脚本会在桌面生成一次性安装脚本：

- `~/Desktop/Laji-签名证书-安装.command`

> **为什么不能丢私钥？**  
> 一旦丢失 `laji-selfsigned.p12` / `.key` 并重新生成，新证书的叶哈希会改变，所有已安装旧版自签包的用户都会再次触发 Squirrel.Mac 签名校验失败，必须重新手动安装。

### 2.2 首次在打包机安装证书（一次性）

macOS 不允许在非 GUI 会话里把自签名证书设为受信任，所以首次构建前需要手动执行一次：

1. 双击桌面上的 `~/Desktop/Laji-签名证书-安装.command`
2. 弹出授权框时输入当前 Mac 的登录密码，点击 **「始终允许」**
3. 确认终端末尾输出：
   ```text
   1 valid identities found
   ```
   其中包含 `Laji Agent Self-Signed`

> **注意**：不需要也不建议让普通用户在他们的机器上安装/信任这张自签名证书。

### 2.3 环境变量覆盖（可选）

`scripts/pack/pack-mac.sh` 默认读取上述路径，如需替换（例如将来切换到 Developer ID 或其他打包机）：

- `LAJI_SIGN_IDENTITY`：默认 `Laji Agent Self-Signed`
- `LAJI_SIGN_KEYCHAIN`：默认 `$HOME/laji-certs/sign.keychain-db`
- `NERVE_UPDATE_URL`：默认 `https://www.ahatec.com.cn/laji`

---

## 3. 打包命令

在仓库根目录执行（不带 `--with-code`，同时打 `x64` 和 `arm64`）：

```bash
./scripts/pack/pack-mac.sh --both --publish never
```

如果国内网络拉 npm 包卡住，可临时指定镜像：

```bash
NPM_REGISTRY=https://registry.npmmirror.com ./scripts/pack/pack-mac.sh --both --publish never
```

打包日志中应确认出现这一行，而不是 `WARN no fixed signing identity`：

```text
==> signing identity: Laji Agent Self-Signed (/Users/<you>/laji-certs/sign.keychain-db)
```

---

## 4. 产物清单（打哪些东西）

构建完成后，产物位于 `apps/laji-agent/release/`：

| 产物 | 用途 | 是否上传更新源 |
| :--- | :--- | :--- |
| `Laji-2.2.2-arm64.dmg` | Apple Silicon（M 系列）手动下载安装包 | 给下载页/分发用 |
| `Laji-2.2.2-x64.dmg` | Intel Mac 手动下载安装包 | 给下载页/分发用 |
| `Laji-2.2.2-arm64.zip` | Apple Silicon 应用内自动更新包（Squirrel.Mac 专用） | **必须上传** |
| `Laji-2.2.2-x64.zip` | Intel Mac 应用内自动更新包（Squirrel.Mac 专用） | **必须上传** |
| `Laji-2.2.2-arm64.zip.blockmap` | `arm64` 差量更新索引（如生成） | 建议一起上传 |
| `Laji-2.2.2-x64.zip.blockmap` | `x64` 差量更新索引（如生成） | 建议一起上传 |
| `latest-mac.yml` | **合并后的双架构更新清单**（由 `scripts/pack/merge-mac-yml.py` 生成） | **必须上传** |

> 中间文件 `latest-mac-arm64.yml` / `latest-mac-x64.yml` 是合并前的单架构备份，不需要上传到线上。

---

## 5. 打包后校验

### 5.1 检查签名与 Designated Requirement（DR）

```bash
codesign -d -r- "apps/laji-agent/release/mac-arm64/Laji.app"
codesign -d -r- "apps/laji-agent/release/mac/Laji.app"
```

- **合格（固定自签名）**：`designated => identifier "com.nerve.laji.agent" and certificate leaf = H"..."`（跨版本稳定）
- **不合格（ad-hoc）**：`designated => cdhash H"..."`（每次构建哈希都会变，自动更新必失败）

### 5.2 检查 Gatekeeper 判定（预期行为）

```bash
spctl -a -vvv "apps/laji-agent/release/mac-arm64/Laji.app"
```

自签名证书未经 Apple 公证，这里仍会显示 `rejected`，这是正常现象：

- 走 `scripts/pack/install-mac.sh` 安装（`ditto` + 清除隔离标记）：无感直接打开
- 浏览器/微信下载 `.dmg` 手动拖入 `/Applications`：首次打开需在「系统设置 → 隐私与安全性」点「仍要打开」

---

## 6. 自动更新行为说明

- **架构自动匹配**：`latest-mac.yml` 合并了 `arm64` 与 `x64` 两个 `.zip`；客户端 `updater.ts` 的 `fileOf()` 与 `MacUpdater.filterFilesForArch()` 会自动按本机架构挑对应 `.zip`。
- **暂停 / 断点续传**：macOS `.zip` 现在走 `update-download.ts` 的块级 Range 下载器，支持暂停、续传与取消。
- **签名不兼容报错提示**：若运行中的旧包（如老 ad-hoc `2.2.2`）校验新包签名失败，界面会明确提示「**安装校验失败**」（不再误报「下载失败」），且隐藏无效的「重试」按钮。
- **升级链路建议实测**：切换成固定自签名后，建议再升一次版本号（如 `2.2.3`）完整实测一遍「检查更新 → 下载 → 暂停/继续 → 重启并安装」，确认 ShipIt 真实替换成功。
