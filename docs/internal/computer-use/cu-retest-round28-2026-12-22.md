# R28 宿主与隔离驱动握手验收（2026-12-22）

> 本轮增量：宿主/CLI 在**编译期**被 `LAJI_BUILD_CU_RETEST_SHA256` 钉死隔离驱动的 SHA-256；每个**实际新连接**先验驱动文件摘要 + 同连接 ping 的 `restricted/pid/window`，通过后才发业务请求。驱动复用 R27（`f182f8b9…` / sha256 `d8de541c…`）。

> ### ⚠️ 醒目声明
> **真机没跑。** 本轮全部结论来自离线门、静态代码复核与字节级镜像判定。
> **模拟进程成功不代表 Chrome 真实绑定成功**——宿主 `verify_driver_receipt` 的回执校验在真机上是否真的落到测试 Chrome 窗口，**未验证**；R26/R27 用伪造/不存在的 pid 得到的"拒绝"或本轮的镜像"通过"，都不能替代真实窗口证据。

## 0. 结论摘要

| 项目 | 结果 |
| --- | --- |
| 三件冻结版本 md5 | **与任务书完全一致**；驱动 sha256 = `d8de541c…` |
| 驱动跨轮同一性 | `cmp` **IDENTICAL**（r27 与 r28 的 isolated 驱动字节相同）→ 门 C 可作**离线**沿用，**不算 R28 真机结果** |
| A–E 五项离线门（复跑） | **全 exit 0**：102 / 13 / 3+18 / 3 OK / 11 OK |
| 静态摘要检查（我复核） | r28 `laji` 与 `liblaji_host.dylib` 各出现 pinned digest **1 次**、`LAJI_CU_TEST_WINDOW` 1 次；**普通构建 15:32 的 `laji`/`liblaji_host.dylib` 出现 0 次** |
| 握手是否"每连接重验" | **是**：唯一 spawn 入口是 `connect_driver`，仅在会话槽为空（新连接）时进入；摘要每次现读文件重算 |
| 重命名普通版绕过 | **不可行**：镜像判定 13/13 通过（普通版 sha256 `0d6b99d6…` ≠ pin；符号链接/错后缀/相对路径全部拒） |
| 普通发行构建不受影响 | **静态成立**：`option_env!` 未设置即 `None`，走原 `spawn(helper)` 路径；产物里根本没有该摘要 |
| Rust 测试计数 | **唯一 19 项**，其中 2 项是 macOS 门控的隔离宿主测试（重叠，**不与 19 相加**）；**未用 cargo 重跑**（禁重编译），按你给的结果如实分列 |
| 真机项（真实绑定、两实例隔离、可信点击、延时） | **一律未验证** |

## 1. 条件判定：仍不具备真机条件

R26/R27 已两次实测，本轮复核不变（`session-readiness.log`）：`who` 只有 `lucongming console` + `ttys000`，`/dev/console` owner = `lucongming`；本地账号仅 `uid=501`；另一台是 Linux 云主机（无 CG/AX）；候选端口 9477/9487/5295 均 0 listeners；未锁屏；`cargo/rustc` 无进程；dev 三进程 81884/81888/81890 在跑；用户 Chrome pid 95993 存活。

**隔离驱动 fail-closed 能否替代会话隔离：不能。** 它保证"不确认就不动手"，但替代不了"窗口同处一个 CG 列表/AX 授权空间"这件事本身；而本轮新增的摘要钉死只解决"跑的是不是那个驱动"，不解决"驱动看到的是不是那个窗口"。所以仍只做只读证明：**零写命令、零 GUI 动作**。

## 2. 冻结版本门与驱动同一性

| 文件 | md5 | sha256 | 尺寸 | mtime |
| --- | --- | --- | --- | --- |
| `target/release/r28/laji` | `cad7e7b93b7827164bd8bff4e8ee883a` | `0b965691…` | 25,324,096 B | 16:21:34 |
| `target/release/r28/liblaji_host.dylib` | `a4a2bffa93a5ab1a2ddab88e1cc303fa` | `e1f4a5c4…` | 22,296,928 B | 16:21:02 |
| `target/release/r28/isolated/laji-cu` | `f182f8b9633c3f0f2fc57f38e63788c4` | `d8de541c75b5d7c3ee0995646bef4840caff02596dc83029fd4c29206a973a29` | 2,029,128 B | 16:03:52 |

- `cmp` 结论：**r27 与 r28 的 isolated 驱动 IDENTICAL**（字节相同、sha256 相同）。
- 对照：R26 isolated 驱动 sha256 `a43ab2ad…`（2,027,336 B）、**普通版驱动 `0d6b99d6…`**（R26 目录下的 `laji-cu`，2,027,336 B，与隔离版 md5 `ac7104a2…` vs `17017c24…` 不同）。
- `target/release/r28/` 下**没有常规 `laji-cu`**，只有 `isolated/` 一份。

## 3. 五项离线门（复跑全通过）与"能不能沿用"的界线

| 门 | 命令 | 结果 | exit | 日志 |
| --- | --- | --- | --- | --- |
| A 目标隔离 | `/tmp/cu-r27-target` | `102 target isolation checks passed` | 0 | `gate-a-target-isolation.log` |
| B 点位归属 | `/tmp/cu-r27-owner` | `13 point ownership tests passed` | 0 | `gate-b-point-ownership.log` |
| C 隔离驱动离线 | `python3 -B scripts/test-cu-isolated-offline.py` | `3 restricted status schemas and 18 offline refusals passed` | 0 | `gate-c-isolated-offline.log` |
| D 绑定脚手架 | `python3 -B scripts/test_cu_retest_scope.py` | `Ran 3 tests … OK` | 0 | `gate-d-retest-scope.log` |
| E 评分 oracle | `python3 -B scripts/test_computer_use_e2e.py` | `Ran 11 tests … OK` | 0 | `gate-e-e2e.log` |

**界线（按要求分开写）**：

- 门 C 的脚本把路径**钉死在 `target/release/r27/isolated/laji-cu`**（并在脚本里断言其 sha256 = `d8de541c…`）。由于 r27 与 r28 驱动**字节相同**，这条结论可作 **R28 的离线沿用**：同一份字节在无绑定/空/畸形三种环境下，status schema 与 18 条拒绝行为一致。
- 但它**不是 R28 的真机结果**：脚本不起宿主、不建连接、不验摘要、不验回执；R28 的真正增量（宿主握手）它一条都没覆盖。
- 门 A/B 用的是 r27 时期编译的预生成测试二进制（未重编译）；它们测的是 `targetscope.swift` / `pointowner.swift` 的判定函数，与 R28 无关。

## 4. 握手逻辑复核（静态/离线）

### 4.1 编译期钉死

`crates/laji-tools/src/computer_use.rs:456`：

```rust
const RETEST_DRIVER: Option<&str> = option_env!("LAJI_BUILD_CU_RETEST_SHA256");
```

`option_env!` 是**编译期**读取：值被烤进产物，运行时改环境变量无效。实测两个产物各含 pinned digest **1 次**（`strings -a`），且都带 `LAJI_CU_TEST_WINDOW` / `LAJI_CU_HELPER` 字符串（`static-digest-scan.log`）——与你的静态检查一致。

### 4.2 启动/首次连接前的强制项

| 要求 | 位置 | 行为 |
| --- | --- | --- |
| 必须有 `LAJI_CU_TEST_WINDOW` | `:493` | 取不到 → `E_TARGET_MISMATCH …未下发操作`，不 spawn |
| `LAJI_CU_HELPER` 必须存在且无回退 | `:621-629` | 若设了但文件不存在 → 返回 `None`；若**未设**且 pin 存在 → **直接 `None`**，绝不回落到 exe 同级 / Resources / 仓库 `bin/laji-cu` |
| helper 必须是绝对路径 | `:470` `verify_retest_target` | `!helper.is_absolute()` → 拒 |
| 必须是普通文件、非符号链接 | `:470-471` | `helper.is_symlink()` → 拒；`is_file()` 失败 → 拒 |
| 路径必须以 `isolated/laji-cu` 结尾 | `:471` | Rust `Path::ends_with` 按**整段**比较（`myisolated/laji-cu` 不算） |
| 字节摘要必须等于 pin | `:474-477` | 现读文件 → `Sha256::digest` → 与 `digest` 逐字符比较 |

**精度说明（如实）**：这些"强制"落在**工具构造 + 首次连接**上，不是进程 `main` 启动瞬间。代价是：进程能起来，但第一次桌面工具调用即被 `E_TARGET_MISMATCH` 拒绝；好处是没有任何一条路径能退化成"用普通驱动顶上"。

### 4.3 每连接重验（而不是只在启动验一次）

`connect_driver`（`:490-500`）是**唯一的 spawn 入口**（`spawn(helper)` 只在此函数内两处调用：`:495` 隔离分支、`:499` 普通分支），而它只在会话槽为空时被调用：

```rust
let mut sess = match guard.take() {
    Some(session) => session,
    None => connect_driver(helper).await?,   // :276（普通调用）/:328（流式 call_raw）
};
```

配合 `discard_exited(&mut guard)`（`:267`/`:317`，子进程退出→清空槽）与"可重试查询断连后重连一次"，可得：

1. **每次新建连接**都会重新走：读 `LAJI_CU_TEST_WINDOW` → **重新从磁盘读文件算 sha256** → spawn → **在该连接上发 ping 校验回执**。
2. 摘要**不缓存**：文件若被换掉，下一次连接就会失败（而不是沿用旧判定）。
3. 回执校验（`:482-488`）：`ping` 与业务请求走**同一个 `Session`**（同一条 stdin/stdout 连接），要求返回的 `data` **完全等于** `{"restricted":true,"pid":<scope.pid>,"window":<scope.window>}`，多一个键、少一个键、值不符都算失败 → `E_TARGET_MISMATCH`。
4. 业务请求只在 `verify_driver_receipt` 返回 `Ok` 之后才发（`connect_driver` 成功 → 调用方才 `roundtrip` 业务 payload）。

**"独立预检不能替代常驻进程握手"是否真落在代码里：是。** 预检（我们离线跑的那些）只是外部脚本；宿主侧不读任何预检产物、不读状态文件、不读 pid 记录，唯一凭据是"连接建立那一刻的字节摘要 + 该连接上的 ping 回执"。预检通过与否对宿主没有任何影响。

### 4.4 残留（不构成本轮失败，下轮判断用）

1. **同连接内不逐请求重验**：一条活连接上连续的业务请求不会重复比对摘要/回执（符合"每个新连接"的设计口径）。若有人能在**会话存活期间**替换掉那个路径上的文件，要到下一次连接才会被发现。
2. **helper 路径在工具构造时定死**（`:254` `helper: locate_helper()`），运行期改 `LAJI_CU_HELPER` 不生效——这是好事（不可中途换驱动），但意味着一次启动只能对应一个驱动路径。
3. 回执 ping 的 `pid/frame_window` 取自 `LAJI_CU_TEST_WINDOW`（`:483`），因此**绑定值与摘要同等重要**：摘要对但 scope 指向别的窗口，回执会因 `restricted/pid/window` 不符被拒——这两条互补，缺一条都留缝。

## 5. "重命名普通版绕过"确实不可行

### 5.1 静态论证（三条独立的门，任一即可拒）

1. **摘要门**：`Sha256(bytes) == pin`。改名、复制、移动都不改变字节，普通版 sha256 = `0d6b99d6cee285c7c01f6b6499870a0d9c01bb4c8fbb547bf0dae77ce198a503` ≠ `d8de541c…`。
2. **路径门**：必须 `ends_with("isolated/laji-cu")`（整段比较），把普通版放到 `.../isolated/laji-cu` 只解决路径，不解决摘要。
3. **符号链接门**：`is_symlink()` 先拒。想用链接指回真驱动也不行；`is_file()` 同链接、`std::fs::read` 读到的是目标内容，但走不到那一步。

### 5.2 离线镜像实测（13/13 通过）

`probe_rename_bypass.py` 用真实文件、逐条重放 `verify_retest_target` 的五项检查（**这是镜像判定，不是运行宿主**），结果：

| 形态 | 判定 | 首个失败点 |
| --- | --- | --- |
| 普通版改名放到 `isolated/laji-cu` | **拒绝** | `digest-mismatch`（`0d6b99d6…`） |
| 在 `isolated/laji-cu` 放符号链接指向真隔离驱动 | **拒绝** | `symlink`（摘要都没读） |
| 真驱动放到 `notisolated/laji-cu` | **拒绝** | `path-suffix` |
| 真驱动放到 `myisolated/laji-cu` | **拒绝** | `path-suffix`（整段语义，字符串后缀会误放，这里不会） |
| 真驱动放在 `laji-cu`（无 isolated 目录） | **拒绝** | `path-suffix` |
| 真驱动就地 `isolated/laji-cu`（对照） | **通过** | —（摘要门通过；回执门未在此处评估） |
| 相对路径形式 | **拒绝** | `not-absolute` |

scope 解析负例（与宿主单测同款输入）6 条全部 `scope-rejected`：`""`、`0:23:title`、`52:0:title`、`52:23: `、`52:23`、`-1:12:name`。

**边界**：镜像证明的是"字节与路径层面，普通版无论如何都过不了摘要门"；它不证明宿主在真机上会正确执行这段代码——那要真机。对照地，宿主自己的单测 `retest_driver_requires_exact_file_and_binding`（`:1295`）已把 copy / 改字节 / 删除 / symlink 四种情形写成断言，由你执行的 2 项隔离宿主测试覆盖。

## 6. 普通发行构建不受影响

- **语义层**：未设 `LAJI_BUILD_CU_RETEST_SHA256` 时 `option_env!` → `None`，`connect_driver` 直接走 `:499 spawn(helper)`，`locate_helper` 走常规候选（exe 同级 → `../Resources` → 仓库 `bin/laji-cu`，`:630-640`）。所有隔离代码都在 `#[cfg(target_os = "macos")]` + `if let Some(digest)` 内，不进普通路径。
- **产物层**：普通构建 `target/release/laji` 与 `target/release/liblaji_host.dylib`（15:32，md5 `52490e74…`/`7f4049fe…`，即 R26 宿主）里 pinned digest 出现 **0 次**——说明该值只随编译变量进入产物。
- **测试层（分列，不合并）**：

| 套件 | 项数 | 来源 | 本轮是否重跑 |
| --- | --- | --- | --- |
| 隔离宿主测试（macOS 门控） | **2** | `retest_driver_requires_exact_file_and_binding`（`:1295`）、`retest_handshake_checks_actual_session_before_business_requests`（`:1324`） | **未重跑**（禁重编译），引用你的结果 |
| `laji-tools` computer_use 普通测试 | **19** | 同文件 `#[test]`/`#[tokio::test]` 共 19 项，**已包含上面 2 项** | **未重跑**，引用你的结果 |

**合计口径：唯一用例 19 项，重叠 2 项，不得相加为 21。** 我在源码里清点确认了这个重叠（`grep -c "#\[test\]|#\[tokio::test\]"` = 19，且 `:1295`/`:1324` 都在其中）。本轮**没有用 cargo 跑任何测试**：`session-readiness.log` 显示无 `cargo/rustc` 进程，我也没有触发构建。

## 7. 真机项：逐条未验证

| 项目 | 状态 |
| --- | --- |
| 宿主在真实测试 Chrome 上完成握手（摘要门 + 回执 `restricted/pid/window` 一致） | **未验证** |
| 真实窗口绑定成功（`frame/read/write` 落到该窗口） | **未验证** |
| 两实例隔离（同名窗口下绑 A 时对 B 零效果） | **未验证** |
| 可信点击、`confirm → next×8 → finish`、`checks=1`、`wrong=0`、`count=8`、`finished=true` | **未验证** |
| `handoff_local_first` / `handoff_local_finish`、桌面零规划 | **未验证** |
| 用例 2 错页名负测、用例 3 `keep-unchecked`/`verify-failed`、用例 4 扩到 5 次 | **未验证** |
| 延时/性能（首击、末次前进→结束、结束→回复、规划次数、图数） | **未验证**，不提供数字 |
| 摘要/回执失败时的真实报错文案与停批行为 | **未验证**（代码路径看是 `E_TARGET_MISMATCH …未下发操作`，但没有真机样本） |

**再次强调：模拟进程成功（包括本轮镜像判定"通过"的那一条）不代表 Chrome 真实绑定成功。**

## 8. 证据与复现

证据目录：`/tmp/cu-retest/r28/offline/`

| 文件 | 内容 |
| --- | --- |
| `run_offline_gates.sh` | **一条命令复现 A–E 门 + 静态摘要扫描 + 版本快照 + 重命名绕过镜像 + 代码锚点 + 环境快照** |
| `gate-a…e-*.log` | 五门输出与 exit |
| `static-digest-scan.log` | r28 CLI/宿主各 1 次 digest 命中；普通构建 0 次 |
| `gate-g-rename-bypass.log` | 13 项镜像判定逐条结果 |
| `probe_rename_bypass.py` | 镜像判定脚本（真实文件、只读源、只写本目录） |
| `versions-frozen.log` | 三件 md5+sha256+尺寸+时间、`cmp` 结论、r26/r28 驱动对照、r28 无常规 laji-cu |
| `code-anchors.log` | `option_env!`、`verify_retest_target`、`verify_driver_receipt`、`connect_driver`、每连接调用点、`locate_helper` 无回退、测试清点 |
| `session-readiness.log` | git/构建工具/dev/会话/账号/端口/锁屏/用户 Chrome |
| `lockstate.py` | 只读锁屏检测 |
| `rename/` | 镜像判定用的临时文件树（普通版副本、符号链接、错后缀副本、对照副本） |

复现：`/tmp/cu-retest/r28/offline/run_offline_gates.sh`

## 9. 纪律声明

未触碰：用户 Chrome（pid 95993 存活，未退出/激活/检查/恢复/修改）、dev 三进程、端口 9477/9487/5295（未绑定）；无 GUI 动作、无窗口查询、无键鼠事件、无 CDP 点击/聚焦/写入；未恢复旧影子窗口、未接管共享 UI 实例、未开放 monitor 指令；**未重编译、未跑 cargo、未改业务代码、未提交、未新增凭据**；未打印完整环境或私人窗口元数据。仓库 dirty 开工 99，收工后仅增加本报告一份。
