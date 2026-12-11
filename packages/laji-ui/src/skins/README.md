# 皮肤包（skins）

一个皮肤包 = 一份元数据 + 一层作用域 CSS。

**皮肤不改变布局结构**，只换配色与形状。要改布局属于骨架级改造，另走契约化路线
（见 `docs/design/骨架级皮肤-UI契约与代码结构.md`），两者不要混在一起。

## 目录

```
skins/
  index.ts            聚合入口：SKIN_PACKAGES 与 defaultSkinAccent
  types.ts            皮肤包契约与 id 联合类型
  terminal/
    index.ts          终端皮肤元数据
    terminal.css      终端皮肤样式（作用域 :root[data-workbench-skin="terminal"]）
  glass/
    index.ts          玻璃态元数据（14 套配色，深浅混排）
    glass.css         玻璃态样式（作用域 :root[data-workbench-skin="glass"]）
    pack.json         旧皮肤包清单存档：只作配色与窗控条色值的源，不参与构建
    preview.svg       旧包预览图存档
```

## 为什么只改变量

内置样式表里有 4400+ 处 `var(--laji-* | --nd-*)` 引用，全部由
`apps/laji-agent/src/renderer/theme.css` 在 `[data-theme]` 下定义。
皮肤只要在更高特异性的作用域里重定义这批变量，整站就换色，不必逐个类名覆盖
—— 这也是皮肤能保持几百行而不是几千行的原因。

变量表达不了的部分才写具体选择器：等宽字体、直角、发光、事件色标。

## 新增一套皮肤

1. `types.ts` 的 `WorkbenchSkinId` 加 id；
2. 建 `skins/<id>/index.ts` 与 `skins/<id>/<id>.css`，样式作用域写
   `:root[data-workbench-skin="<id>"]`；
3. `skins/index.ts` 的 `SKIN_PACKAGES` 里登记；
4. `apps/laji-agent/src/shared/settings.ts` 的 `WORKBENCH_SKINS` 加条目
   （样式没写完就标 `pending: true`，设置页会显示为不可选）；
5. `apps/laji-agent/src/renderer/main.tsx` 样式区块末尾加一条
   `import "@laji/ui/skins/<id>/<id>.css";` —— 必须排在内置样式之后；
6. `test/state.test.ts` 里同步断言，锁住两边 id 集合一致。

## 已知限制

- **终端皮肤强制暗色**：`[data-theme="light"]` 下也是暗色。终端风做亮色版会失去辨识度。
- **全等宽**：外壳与回答正文都走 `--laji-tty-mono`。中文靠 CJK 等宽字体兜底，缺字体时退回系统黑体，行宽会略松——这是终端风格的固有代价。
- **字符标记**：`is-done` / `is-live` / `failed` 三态由字符 `✓` / `›` / `×` 表达，默认未开始为 `·`；行内 SVG 图标被隐藏。
- **去容器化**：`harness-block` / `harness-card` / `harness-panel` 匹配到的内容块一律透明背景 + 左侧竖线，无圆角无阴影。
- **扫描线**：`body::after` 一层 `fixed` 渐变叠层，属合成层，不与内容一起重绘。
- **提示符**：Composer 左侧 `❯`，绝对定位，不参与其 flex 布局。
- **不做全局 CRT 扫描线与全局发光**：整页重绘成本高，只在活动行上开发光。
- **配色变体未在设置页暴露**：`data-skin-accent` 已支持 green / amber / laji，
  CSS 通路是活的，设置项留给二期。

## studio 的 Agent 时间线层

## glass（玻璃态）的深浅混排

glass 的 14 套配色里有四套亮色玻璃：`paper` / `seaglass` / `dawn` / `moss`。
单值 `theme` 表达不了这种混排，所以元数据同时声明 `themeByAccent`；
`settings.ts` 的 `builtinSkinTheme(skin, accent)` 先查变体表、再回落皮肤级 `theme`，
`test/skin-packages.test.ts` 锁住两边一致。新增变体时两处都要改，否则亮色变体会
沿用深色的 `[data-theme="dark"]` 硬编码底色。

窗控条（原生 caption）配色不在这个包里：内置皮肤走 `apps/laji-agent/src/main/window.ts`
的 `GLASS_ACCENT_CHROME`，改配色要同步那张表，否则浅色变体右上角会留一块深色角。

`studio/studio-timeline.css` 单独承担 harness stream（`.activity-stream` / `.harness-stream-row`）
的视觉：图标节点化、相邻行连接线、运行/失败态、`run-fold-bar` 折叠头。
由 `main.tsx` 排在 `studio-v8.css` 之后引入；作用域 `[data-workbench-skin="studio"]`，
其他皮肤不受影响。要复用只改作用域与 `--tl-*` 变量，不要复制规则。
