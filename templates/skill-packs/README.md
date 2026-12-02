# 技能包模板（「下载模板」的内容源）

这个目录是「能力中心 → 技能 → 添加技能 ▾ → 下载模板」导出的**唯一来源**：
打包时经 electron-builder `extraResources` 原样落到 `resources/templates/skill-packs`
（同一相对路径），下载时整体打成 `Laji-技能模板.zip`（顶层是各模板目录 + `怎么改.md`），
解压即可编辑再上传。

> 与专家包模板（`templates/expert-packs/`）同构：源只有一份，就放在这个顶层 `templates/` 下，
> 由 `apps/laji-agent/src/main/skill-templates.ts` 解析，`test/skill-templates.test.ts`
> 用真实校验器守着——模板写错一个字段，单测先红，不会等到用户上传才发现。
>
> **不要挪回 `docs/`**：`docs/` 不进开发镜像、也不是装机版资产，挪回那一刻「下载模板」
> 就会在真实安装上落空（这个坑踩过一次）。

## 三套模板

| 目录 | 演示什么 | 包含 |
|---|---|---|
| `my-skill/` | 最小可用包 | `SKILL.md` |
| `my-skill-with-references/` | 正文瘦身 + 长内容外置 | `SKILL.md`、`references/`、`assets/` |
| `my-skill-with-scripts/` | 随包脚本 | `SKILL.md`、`scripts/` |

挑选建议：先复制 `my-skill/` 跑通上传流程，再按需要把另外两套里的目录搬过来。

## 字段与格式的权威文档

- 上手说明（会随 zip 一起发出去）：`怎么改.md`
- 技能包格式 v1 与验收标准：`docs/需求/Skill-需求与验收标准.md` §3
- 真实校验器：`apps/laji-agent/src/shared/skill-format.ts`（front matter 规则以此为准）
- 上传时的落点与载荷目录白名单：`apps/laji-agent/src/main/skills-store.ts`

## 维护规则

- **不要**在模板里写死 `pack.json`：上传时会跳过，展示元数据由市场侧维护。
- 改模板后跑 `npm run test -- skill-templates`（在 `apps/laji-agent/` 下执行）。
- 新增模板目录 = 多一个可选模板，记得让 `SKILL.md` 的 `name` 与目录名一致。
