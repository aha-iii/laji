# Third-party notices (desktop renderer)

## 大肥鱼 desk pet (codex-deepseek-pet)

Files: `src/renderer/components/pet-motion.ts`, `src/renderer/components/pet-whale.ts`,
`src/renderer/assets/pets/whale/*.png`, `src/renderer/assets/pets/dafeiyu.png`.

- 作者：YunYueSama
- 仓库：https://github.com/YunYueSama/codex-deepseek-pet
- 许可：大肥鱼项目署名许可 1.0（自定义许可，非标准 MIT）：允许使用、修改、分享及商用，
  必须注明作者与本仓库地址，修改后注明经过修改
- 本项目对上述材料做了修改：动作采样器改为 TypeScript（`pet-motion.ts`），
  新增 canvas 渲染层（`pet-whale.ts`），图集只保留 idle / walk / turn 三张并按本项目的
  盒子尺寸重采样；台白、交互与提醒逻辑为本项目自有实现

## Seti icon theme (VS Code)

Files: `src/renderer/assets/seti.woff`, `src/renderer/assets/seti-icon-theme.json`,
generated data in `src/renderer/seti-icons.generated.ts`.

- Source: https://github.com/microsoft/vscode/tree/main/extensions/theme-seti
  (visual design from https://github.com/jesseweed/seti-ui)
- License: MIT (VS Code `extensions/theme-seti/LICENSE.txt`), icon designs by Jesse Weed

Regenerate the data module after replacing the theme JSON:

```powershell
cd apps/laji-agent
node scripts/gen-seti-icons.mjs
```
## Agent Skills (anthropics/skills)

Files: `packs/skills/{canvas-design,algorithmic-art,frontend-design,theme-factory,slack-gif-creator,web-artifacts-builder,mcp-builder,claude-api,doc-coauthoring,internal-comms,discernment-nudge,skill-creator}/**`

- Source: https://github.com/anthropics/skills
- License: Apache-2.0; each pack keeps its upstream `LICENSE.txt`
- Changes made here: SKILL.md front matter rewritten to the Laji pack shape —
  `description` translated to Chinese, the original English description preserved
  verbatim in `description_i18n`; added `pack.json` (category / version metadata).
  Skill bodies, scripts, references and assets are unmodified upstream copies.
```
