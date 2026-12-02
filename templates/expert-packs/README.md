# Laji 专家包 / 专家团包 模板集（v3）

三份**可直接复制、可直接上传**的模板。放在 `docs/` 下不会被内置市场扫描到、也不影响守护测试
`test/expert-packs.test.ts`，但可以在 Laji UI 里直接「上传专家包」安装体验。

| 目录 | 类型 | `id` | 成员 | 随包能力 |
|---|---|---|---|---|
| `tech-expert-team/` | 专家团 | `tech-expert-team` | 6（含主理人） | 1 技能 + 1 参考资产 + **1 脚本** + 6 头像 |
| `finance-research-demo/` | 专家团 | `finance-research-demo` | 5（含主理人） | 1 技能 + 1 参考资产 + **1 脚本** + 5 头像 |
| `single-expert-template/` | 单专家 | `single-expert-template` | — | 骨架（含职位、作者、默认提示词、随包能力写法） |

三个 `id` 与成员 `id` 均已确认不与内置包冲突（上传安装后不会出现"同 id 两个文件"的二义）。

**v3 相对 v2 补齐的元数据**：作者（`author`）、单专家职位（`profession`）、默认起始提示词
（`defaultPrompt`）、领域本地化（`domain_i18n`）、条目级多语言（`tags` / `prompts` / 成员名与职务
可直接写 `{"zh":…,"en":…}`）、以及**包内可执行脚本 `bin/`**。每个字段都有真实消费方（详情页 /
卡片 / 领域筛选 / 编译产物），不存在只写不读的摆设字段。

---

## 一、怎么用

### 0. 从应用内下载（给最终用户的路）

Laji → **能力中心 → 专家 → 「添加专家 ▾」→「下载模板」**：弹出系统**另存为**对话框，用户自选
位置后导出一个 `Laji-专家模板.zip`（默认落在「下载」目录），解压即得各模板包目录。

zip 顶层第一条是 **`怎么改.md`**（id 规则、能改哪些字段、团队包成员 id 唯一性、上传步骤）——
解压即可见，用户不用靠上传报错反推规则。
zip 覆盖同名文件前由系统对话框确认，点第二次是安全的。应用内下载是这条链路的唯一用户入口——
**从零手写专家的入口已随之下线**，新建专家的路径就是「下载模板 → 解压 → 改 → 上传」。

解析顺序（源只有一份，仓库顶层 `templates/expert-packs/`）：

| 运行形态 | 模板来自 |
|---|---|
| 开发 / 开发镜像 | `LAJI_DEV_REPO` 指向的仓库（镜像根有 `.laji-canonical-root`），或从 `appRoot` 逐级向上找 |
| 已打包 | `resources/templates/expert-packs`（`electron-builder` 的 `extraResources` 把顶层 `templates/` 原样拷入） |

### 1. 直接上传体验（最快）

Laji → **能力中心 → 专家 → 「添加专家 ▾」→「上传专家包」** → 选中某个包目录（选目录即可，不必打 zip）。

上传走**预检 + 确认**：`experts:precheckUpload` 先只读解析包的 id，分类报告冲突——
`own`（覆盖自己上传的，弹确认框）、`bundled-default`（覆盖内置默认专家，显式警告"不可自动恢复"）、
`plugin`（插件包专家，直接拒绝）；团队成员 id 与已有专家/其他团队成员撞名时**点名报错**，
不上传不落盘。硬闸在 `experts-store.ts::upload`（`confirmOverwrite` 是唯一放行通道），
渲染层确认框只是 sugar——绕过 UI 也绕不过闸。

落点：`~/.laji/experts/`。此外安装器还会：

| 产物 | 落点 | 来源 |
|---|---|---|
| 专家文件 | `~/.laji/experts/custom--<id>.md` | 编译 `metadata.json` + persona |
| 团成员隐藏文件 | `~/.laji/experts/team--<team>--<member>.md` | `members/<member>/persona.md` |
| 团队拓扑 | `~/.laji/teams-registry.json` | `kind`/`lead`/`members`/`routes` |
| 随包技能 | `~/.laji/skills/<skill>/` + `skills-registry.json` | 包内 `skills/` |
| 随包资产 | `~/.laji/expert-assets/<id>/` | 包内 `assets/` |
| 随包脚本 | `~/.laji/expert-bin/<id>/` | 包内 `bin/`（**只复制，安装期绝不执行**） |
| 头像 | `~/.laji/expert-avatars/<file>` | `avatar` 字段指向的文件 |
| 资产台账 | `~/.laji/expert-bundles.json` | 上面这些的回收凭据 |

> zip 也支持：`metadata.json` 在压缩包**根目录或下一层**即可。解压走系统 `tar`，别加密。

### 2. 变成内置包

```bash
cp -r templates/expert-packs/tech-expert-team packs/experts/
```

然后重打包（或 dev 下同步镜像的 `packs/`），它就会出现在市场列表里。

### 3. 当模板改写

复制目录 → 改 `metadata.json` 的 `id`（**必须换**）→ 改 `name` / `description` / `when` / `not_when`
→ 重写 `persona.md`。

---

## 二、目录结构

```
<id>/
├── metadata.json          # 元数据（JSON），唯一的结构来源
├── persona.md             # 单专家：人格正文，纯 Markdown，不要再写 front matter
├── members/<member-id>/persona.md   # 团包：每个成员一份，路径是硬约定
├── skills/<skill-name>/SKILL.md     # 可选：随包技能（每个子目录一份完整技能）
├── assets/**                        # 可选：随包参考文件（只读）
├── bin/**                           # 可选：随包可执行脚本（会在本机真实运行）
└── avatars/*.svg                    # 可选：头像（png/jpg/webp/gif/avif 都行）
```

`skills/` / `assets/` / `bin/` 都是**约定优于配置**：目录存在就安装，不需要在 `metadata.json` 里声明。
代价是必须严格——`skills/<dir>` 缺 `SKILL.md` 会**直接报错**而不是静默跳过（这个仓库里
"fail-silent 扫描 → 内容悄悄消失"已经是最难查的一类故障）。

`files.persona` 在团包里**必须指向主理人**：`"members/<lead-id>/persona.md"`。

---

## 三、`metadata.json` 字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | ✅ | `^[a-z][a-z0-9-]*$`；运行时 `CreateRun.expert="<id>"` / `subagent(agent:"<id>")` 用它 |
| `name` | ✅ | 展示名。单专家用**职能名**，团用**团队名** |
| `description` | ✅ | 卡片摘要，一句话 |
| `files.persona` | ✅ | 单专家 `"persona.md"`；团 `"members/<lead>/persona.md"` |
| `when[]` / `not_when[]` | ✅ | 各 ≥1 条。主 Agent 的「何时委派 / 何时不要委派」 |
| `version` | | semver，市场展示 |
| `domain` | | 顶层领域分组：开发／财经／日常工作／产品设计／游戏（写别的值也能用，界面会自动多出一个 chip） |
| `domain_i18n` | | `{ "en": "Development" }`。领域 chip 的本地化标签——不写的话英文界面会显示中文领域名 |
| `avatar` | | **包内相对路径**（如 `avatars/lead.svg`）。禁止绝对路径与 `..` |
| `name_i18n` / `description_i18n` | | `{ "en": "…" }` 按语言覆盖展示文案；`name` / `description` 仍是基准值 |
| `author` | | `{ "name": "…", "email?": "…", "url?": "…" }`，详情页页脚署名。缺 `name` 会被丢弃 |
| `profession` / `profession_i18n` | | **单专家**的职位（团包职位写在成员上）。显示在详情页标题下 |
| `defaultPrompt` / `defaultPrompt_i18n` | | "用它开头"的一句话。详情页渲染成主按钮，点击复制到剪贴板。**与 `prompts` 重复的条目会被详情页去重**（内置包惯用 `prompts[0] === defaultPrompt`，此时列表从第二条开始显示） |
| `assetsNote` | | 一段说明，注入编译产物，告诉专家 `assets/` 里的文件是干什么的 |
| `binNote` | | 一段说明，注入编译产物，告诉专家 `bin/` 里的脚本**何时该跑**；也是详情页脚本卡片的副行与弹框描述（面向用户的用途一句话） |
| `tags[]` `prompts[]` | | 卡片/详情展示用。每条可写成 `"财经"` 或 `{"zh":"财经","en":"Finance"}` |
| `preset` `model` | | 能力预设／模型档位名，**引用** `config.toml` 里已有的定义（见「能力面治理」） |
| `tools[]` | | 工具白名单，与 Run 工具集**求交**；省略 = 不收窄。**也可写在 `members[]` 上** |
| `mcp_servers[]` | | **三态**：省略 = 继承会话；`[]` = 全禁 MCP；非空 = 与父白名单**求交** |
| `skills[]` | | **三态**：省略 = 继承；`[]` = 不注入任何技能；`["a"]` = 只留已装的 `a` |
| `kind` | 团✅ | 写 `"team"` |
| `lead` | 团✅ | 主理人 member id，必须在 `members` 里 |
| `members[]` | 团✅ | `{id, name, profession, role, tools?, preset?, avatar?}`；`name` / `profession` 同样可写 `{"zh":…,"en":…}` |
| `routes[]` | 团✅ | `{id, when, flow: [memberId…], gates?: [...]}` |

`when` / `not_when` 是**硬校验**：缺了 `validateExpertMetadata` 直接返回错误，包加载失败。

### 展示字段怎么抵达界面：`display:` 一行

`profession` / `author` / `tags` / `prompts` / `defaultPrompt` / `domain_i18n` **daemon 一概不读**，
但界面卡片是从**已安装的 `.md` 文件**重建的（不是回读 `metadata.json`）。所以安装时这些字段会被
序列化成**一行 JSON** 写进 front matter：

```yaml
display: {"author":{"name":"Laji 模板组"},"tags":[{"base":"研发","i18n":{"zh":"研发","en":"Engineering"}}]}
```

daemon 按固定白名单取键、忽略未知键，这一行对它完全透明；界面则据此还原出完整卡片。
**作者不需要手写这一行**——写 `metadata.json` 即可，编译器负责生成。

### 能力面治理：专家能碰什么

`preset` / `model` / `tools` / `mcp_servers` / `skills` 决定专家**能碰什么**，是专家包里"最小权限"
的唯一载体。daemon 侧由 `resolve_expert_capabilities` 合成（`crates/laji-expert/src/capabilities.rs`）。

**`tools` / `mcp_servers` / `skills` 都是三态**，"省略"和"写空数组"语义完全不同：

| 写法 | `tools` | `mcp_servers` | `skills` |
|---|---|---|---|
| **省略**（键不出现） | 不收窄 | 继承会话已连接的 MCP | 继承全部技能目录 |
| **`[]`**（显式空） | 不收窄（同省略） | **剥离全部 `mcp:*` 工具** | **不注入任何技能** |
| **`["a"]`**（非空） | 与该 Run 工具集**求交** | 与父 Run 白名单**求交** | 只保留已安装的 `a` |

`tools` 里写短名（`read_file`）或全名（`builtin:read_file`）都行，编译器自动补 `builtin:` 前缀。

三个模板各演示一种用法：

- **`tech-expert-team`** —— 团队层给全集，**6 个成员各自收窄**：主理人只读（拿不到 `apply_patch`），
  SRE 能 `run_terminal` 但只能 `apply_patch`（无 `write_file`），QA 能跑测试但没有删除 / 改名权。
  收窄的**方向必须单调**——成员的集合永远是团队集合的子集，这一点有测试锁住。
- **`finance-research-demo`** —— **只读边界**：给了 `web_search` / `web_fetch`，刻意不给
  `run_terminal` / `apply_patch` / `delete_file`。研究型专家不该改代码。
- **`single-expert-template`** —— 演示两个**显式空**（`mcp_servers: []` + `skills: []`），即"最窄起点"。
  把这两行删掉就恢复继承——**这是三态里唯一会因手滑而反转语义的地方**。

> ⚠️ **`tools` 写错工具名会静默收窄。** 白名单是精确求交，写了一个不存在的工具不会报错，
> 只会让专家少一个工具。改完务必在真实 Run 里确认专家拿得到需要的工具。
> 生产包建议**省略**这几个键（继承），只在确实需要强约束时收窄。

`preset` / `model` 是**引用**而非定义：`preset` 指向 `config.toml` 的 `[[capabilities.presets]]`，
`model` 指向 `[[model.profiles]]`。模板刻意不写死它们，避免引用一个用户机器上不存在的名字。

**团队包在哪个层级声明？** 团队层（`metadata.json` 顶层）管团队作为整体被调用时的能力面；
成员层（`members[]` 内）管该成员被 `subagent(agent:"<member-id>")` 拉起来时的能力面。
成员层目前支持 `tools` 与 `preset`，其余继承团队。

---

## 四、路由与质量闸门（`routes[].gates`）

一条 route 描述"什么情况下按什么顺序派谁"；`gates` 描述"每一步必须验收什么、不过怎么办"。
**没有闸门的编排等于没有编排**——成员说"做完了"就直接进下一步，是这类多角色包的典型失败。

```json
{
  "id": "feature",
  "when": "新功能开发，前后端都需要改动",
  "flow": ["tech-team-architect", "tech-team-backend", "tech-team-frontend", "tech-team-qa"],
  "gates": [
    {
      "after": "tech-team-architect",
      "require": [
        "接口契约逐字段齐全：路径／方法／入参／出参／错误码",
        "明确列出本方案不做的事（范围边界）"
      ],
      "onFail": "retry",
      "maxRounds": 2
    }
  ]
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `after` | | 该闸门检查**哪个成员**的产出。必须是本条 `flow` 里的 id；**省略 = 整条路由跑完后判定** |
| `require[]` | ✅ | ≥1 条可判定的验收标准。写"质量要好"没用，写"契约逐字段齐全"才能判 |
| `onFail` | | `retry`（退回重做，默认）／`escalate`（升级给用户）／`abort`（终止路由） |
| `maxRounds` | | 1–5，仅在 `onFail: "retry"` 时有效，默认 2 |

校验是 fail-fast，以下都会让包**加载失败**：`require` 为空、`after` 不在 `flow` 里、
`onFail` 不是三个枚举之一、`maxRounds` 越界或与 `onFail` 冲突、route id 重复。

闸门不是给人看的装饰：安装时它会被编译成 markdown 附到主理人 persona 末尾（见第七节），
**模型实际读到的是同一份内容**，UI 里展示的也是同一份，三者不会漂移。

---

## 五、随包技能 / 参考资产 / 可执行脚本

### `skills/<name>/SKILL.md`

标准技能包（和 `packs/skills/` 同格式，可带 `references/`、`scripts/`、`assets/`）。
安装时整目录复制到 `~/.laji/skills/<skill-name>/` 并在 `skills-registry.json` 里自动启用，
在能力中心里以「**专家包**」来源显示。技能名取自 `SKILL.md` 的 front matter `name:`，不是目录名。

想把它限定成本专家专用，就在 `metadata.json` 写 `"skills": ["<技能名>"]`。

### `assets/**`

任意参考文件（规范、清单、模板、数据字典）。安装时整目录复制到 `~/.laji/expert-assets/<id>/`，
**每份文件的绝对路径会被自动追加到主理人 persona 末尾**，专家用 `builtin:read_file` 直接读。
`metadata.json` 的 `assetsNote` 用来解释这批文件是干什么的。

### `bin/**` —— 可执行脚本

包内脚本，例如 `bin/check-api-contract.py`。安装时整目录复制到 `~/.laji/expert-bin/<id>/`，
**文件名与可执行位都保留，但安装器一行都不会执行它们**。

这是唯一一类"能改变用户机器"的随包内容，所以三道约束是刻意设计的：

1. **与 `assets/` 分树存放**（`expert-bin/` 而非 `expert-assets/` 的子目录）：资产是只读材料，
   脚本是可执行的，放在一起意味着"清理只读文件"有可能连带删掉脚本。
2. **执行条件写进编译产物**：`renderPackAppendix` 会在主理人 persona 末尾生成一段脚本清单
   （绝对路径）+ 三条前置条件——用户明确要求、模型已读过脚本、已向用户说明要跑什么。
   脚本不会因为"包里有"就被顺手跑掉。
3. **界面中性展示**：脚本与技能在详情页**同形状同色系**（不设警示色、不写黄色警示文案），
   卡片副行与弹框描述都取 `binNote`。安全边界靠"执行条件"本身，不靠 UI 上的感叹号 ——
   面板里堆的警示文字只会被用户当噪音。

`binNote` 用来解释这批脚本是干什么的、什么时候值得跑，**同时就是卡片副行与弹框里的那句描述**，
所以按"给用户看的一句话用途"来写。写法参见
`tech-expert-team/bin/check-api-contract.py`（校验接口契约清单的字段完整性，退出码 0/1 可判断）
与 `finance-research-demo/bin/tally-positions.py`（持仓集中度与行业分布统计）。

> 脚本请自带 `usage:` 与明确的退出码，并且**只用标准库**：它会在别人的机器上、以不确定的
> Python/Node 版本运行，任何第三方依赖都是一次静默失败的机会。

### 卸载与回收

台账 `~/.laji/expert-bundles.json` 记录每个专家带进来的技能／资产／脚本／头像。
删除专家时自动回收：资产目录、脚本目录与头像直接删；技能**只有在没有其他专家引用时**才删。
重装同一个包会先清旧版本再装，不会残留。

如果包里的技能名与已有的非本包技能重名，安装会**直接报错**（提示改名或先卸载），
不会悄悄覆盖用户自己写的技能。

### 限制

- 头像 ≤ 256 KB，支持 `svg/png/jpg/jpeg/webp/gif/avif`。超限或读不出来会静默回退到字母块（不报错）。
- 头像是**内联成 data URI** 提供给界面的（CSP 是 `img-src 'self' data: blob: https:`），
  所以别放几十 MB 的大图。

---

## 六、多语言

**标量字段**（`name` / `description` / `profession` / `defaultPrompt`）有两种等价写法，
解析后归一化成一模一样的内部结构：

```json
{ "name": "技术专家团队", "name_i18n": { "en": "Engineering Delivery Team" } }
```

```json
{ "name": { "zh": "技术专家团队", "en": "Engineering Delivery Team" } }
```

**列表 / 条目字段**（`tags[]`、`prompts[]`、成员的 `name` 与 `profession`）用内联对象，
可以逐条混写：

```json
{
  "tags": [
    { "zh": "研发", "en": "Engineering" },
    "前后端"
  ]
}
```

基准值优先取 `zh`，其次 `zh-CN`、`en`，再不然取第一个声明的语言——**永远不会因为只写了
英文而把字段解析成空**。界面按当前 locale 取，取不到回落到基准值。

编译产物里 `name` / `description` 的多语言写成 `name_en: ...` 这样的**平铺键**（不是嵌套 YAML）
——daemon 的 front matter 读取器用 `trim().strip_prefix("name:")` 匹配键，嵌套块里缩进的
`name:` 会劫持顶层字段。其余字段走 `display:` 那一行 JSON。

---

## 七、哪些内容是自动生成的（重要）

安装时，persona 末尾会自动追加下列段落（源码：`renderPackAppendix`，**单专家包同样适用**）：

1. **团队花名册** —— 成员 id / 姓名 / 角色 / 职责（仅团包）
2. **SOP 路由与质量闸门** —— 每条路由的触发条件、执行顺序、逐个闸门的判定清单与失败处置（仅团包）
3. **随包技能**（有则生成）
4. **随包参考资产**（有则生成，附绝对路径）
5. **随包脚本**（有则生成，附绝对路径 + 三条执行前置条件）

什么都没有的包不会得到一段空注释——附录为空时直接不追加。

**所以 persona 里不要手写成员表、路由表、闸门表。** 同一份信息写两处，改一处忘一处，
模型会同时看到两份互相矛盾的说法——这正是 v1 模板的隐患。本目录的主理人 persona 已经把
那些表格删掉，只留行为准则（工作流分层判定、子任务下发规范、协作铁律、严禁行为、反馈回路规则）。

> 为什么不用改 daemon：附录是编译进 persona **正文**的，daemon 只做"取 body 注入"，
> 所以结构化闸门不需要 Rust 侧解析、不需要重编 `laji.exe`。

---

## 八、改写时的坑

1. **成员 id 必须全局唯一**。安装后成员是真实专家文件，同 id 两个文件会让 agentd 查找产生二义。约定：成员 id 带 `-team-` 段（`tech-team-backend`）。
2. **成员 id 不能等于团 id**，也不能重复。fail-fast（T1–T6），错了当场抛错。
3. **团包必须有 `routes` 且至少一条**；`flow` 引用不存在的成员、`gates.after` 引用不在 `flow` 里的成员，都会直接失败。
4. **`avatar` 只能是包内相对路径**。绝对路径、盘符、UNC、`..` 一律拒绝（防止恶意包复制宿主机文件）。
5. **`usageCount` 是死字段**——`TeamDetailDialog` 早就没渲染它了，别写。
6. **市场扫描是 fail-silent**：包写错**不报错，只会从列表里消失**。排查「我的包没出现」先跑校验：

```bash
cd apps/laji-agent
npx vitest run --no-file-parallelism test/expert-format.test.ts
```

7. **别手写 `display:` 那一行**。它是编译产物；手工写会在下次安装时被覆盖，而且里面的
   `tags` 是**已归一化**形态（`{base, i18n}`），跟 `metadata.json` 里能写的形态不是一回事。
8. **职位写在正确的地方**：单专家写顶层 `profession`；团包的职位写在 `members[].profession`
   （团包顶层的 `profession` 不生效，团的身份由成员承载）。
9. **`bin/` 里的脚本只用标准库**，并写好 `usage:` 与退出码。它会在别人机器上、以不确定的
   运行时版本执行；引第三方包就是给自己埋一次静默失败。**不要在脚本里读写包外的路径**。`

---

## 九、与 WorkBuddy 专家包格式的差异

WorkBuddy 的专家包在 `.codebuddy-plugin/` 下（本机实例可看 `~/.workbuddy/plugins/cache/experts/`）。
两者不是同一套格式，**别互相照抄**：

| 维度 | WorkBuddy | Laji（本模板 v3） |
|---|---|---|
| 清单文件 | `plugin.json` | `metadata.json` |
| 人格文件 | `agents/<id>.md`（带 front matter） | `members/<id>/persona.md`（纯 body） |
| 团队拓扑 | `teamInfo` 只有名单，工作流写在散文里 | `routes[]` 结构化 + **`gates[]` 机读闸门** |
| 装载校验 | 无 schema 校验，成员 id 写错要等运行时才炸 | T1–T6 fail-fast，含闸门语义校验 |
| 多语言 | 全字段 `{en, zh}` | 标量可写 `_i18n` 兄弟键或内联对象；列表条目内联对象（能力等价） |
| 作者署名 | `author` | `author`（详情页页脚） |
| 职位 | `profession` | `profession`（单专家）/ `members[].profession`（团） |
| 头像 | `avatars/*.png` + `avatar` | `avatar`（包内相对路径，安装后内联为 data URI） |
| 分类 | `categoryId`（编号分类，需存在于固定分类表） | `domain` + `domain_i18n`（自由字符串，界面自动发现新领域） |
| 依赖声明 | `dependencies.connectors` | `mcp_servers[]`——**三态**：省略 = 继承 / `[]` = 全禁 / 非空 = 与父求交 |
| 引导语 | `defaultInitPrompt` + `quickPrompts` | `defaultPrompt` + `prompts[]` |
| 工具白名单 | ❌ 无 | `tools[]`，与该 Run 工具集求交；**成员可各自再收窄** |
| 能力预设 / 模型档位 | ❌ 无 | `preset` / `model`，引用 `config.toml` 的 presets / profiles |
| 技能目录过滤 | ❌ 无 | `skills[]`——**三态**：继承 / 全禁 / 白名单 |
| 可携带能力 | `skills/<name>/` + `bin/*.py` | `skills/<name>/` + `assets/**` + `bin/**`——**三类均已支持** |
| 委派参数 | `name` + `subagent_type` | **`agent`** + `description`；Laji **没有** `name` / `subagent_type` |

一句话分三层看：

- **展示层**——基本对齐（多语言、署名、职位、头像、分类、引导语、随包技能 / 参考资产 / 可执行脚本）。
- **能力面治理层**——**Laji 领先**。`tools` 白名单、`preset` 能力预设、`model` 档位、`skills` 目录过滤、
  `mcp_servers` 三态，WorkBuddy 只有 `dependencies.connectors` 这一项，等于只能声明"要连什么"，
  不能声明"不许碰什么"。最小权限这件事上两边不在同一档。
- **编排层**——**Laji 独有**。结构化路由 + 机读闸门 + 装载期 fail-fast 校验，以及每次安装都重新生成的
  权威附录。WorkBuddy 的团队工作流仍是写在 persona 散文里，无法校验，也无法保证 UI 与模型读到的是同一份。

---

## 十、Persona 质量基线

- **成员 persona**：6–9 条可执行工作准则（含明确禁止项 + 固定输出格式），不写空泛口号。
- **主理人 persona** 要包含：工作流分层（档位 + 判定顺序 + 「宁选轻流程」倾向）、
  子任务下发规范（`builtin:subagent` 的真实参数，**不是** WorkBuddy 那套 `name`/`subagent_type`）、
  协作铁律、严禁行为 ❌ 清单、闸门处置规则、增量开发、向用户汇总的格式、输出语言一致。
  **不要**再手写成员表／路由表／闸门表——那是自动生成的。

参考密度：`tech-expert-team/members/tech-team-lead/persona.md`。

---

## 十一、校验

模板是"文档性质"的产物——产品里没有代码加载它们，所以**改错了没人会发现**：包会静默地不进 hub。
因此有一份**常驻守护测试**盯着它们：

```bash
cd apps/laji-agent
npx vitest run test/expert-templates.test.ts test/expert-format.test.ts
```

`test/expert-templates.test.ts` 走的是**真实校验器 + 真实安装器**（`loadTeamPack` /
`ExpertsStore.upload`），`LAJI_CONFIG_DIR` 指向 `mkdtemp`，模板缺失时整组 skip。
它锁住的是这些最容易静默回归的点：

- `display:` 必须能**原样往返**（`tags` 条目的 `i18n` 最容易在这一步被吃掉）；
- 只写英文的 locale 对象**不能解析成空**（基准值要有回退）；
- 卸载一个包**不能连带删掉兄弟包**的脚本 / 资产目录；
- `assets/` 与 `bin/` **各自**落到自己的树里，卸载各自回收；
- 单专家包也要拿到附录（脚本段落曾经只在团队路径上生成）；
- 成员的工具白名单**永远是团队白名单的子集**（单调收窄）；
- `mcp_servers: []` / `skills: []` 不能被塌陷成"省略"——那会把"全禁"反转成"继承"。

新增模板时**顺手加一条断言**，比事后手点 UI 可靠得多。
