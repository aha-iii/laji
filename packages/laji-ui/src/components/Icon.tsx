// Inline SVG icons (stroke = currentColor) so the panel needs no icon font.

export type IconName =
  | "shield"
  | "monitor"
  | "history"
  | "skill"
  | "branch"
  | "plus"
  | "send"
  | "arrow-up"
  | "stop"
  | "pause"
  | "chevron"
  | "check"
  | "x"
  | "terminal"
  | "file"
  | "search"
  | "pencil"
  | "plug"
  | "diff"
  | "copy"
  | "warning"
  | "settings"
  | "refresh"
  | "attach"
  | "selection"
  | "event"
  | "users"
  | "download"
  | "upload"
  | "sparkles"
  | "share"
  | "layers"
  | "todoLine"
  | "enter"
  | "trash"
  | "git"
  | "commitNode"
  /** Brand marks for the strip's Git / Commit pair (user-provided fills, 1024 grid). */
  | "gitLogo"
  | "commitLogo"
  /** IDEA 面板头工具条：收拢 / 展开（用户提供的 1024 网格原版路径）、定位当前文件（24 网格描边）。 */
  | "collapseAll"
  | "expandAll"
  | "locate"
  /** Git 日志树：JetBrains 原版 vcs 分支 Ψ / 文件夹 / 价签 tag（16 网格，fill）。 */
  | "vcsBranch"
  | "vcsFolder"
  | "vcsTag"
  | "folder"
  | "editorView"
  | "externalLaunch"
  | "message"
  | "arrowLeft"
  | "listChecks"
  | "more"
  | "moreVertical"
  | "arrowRight"
  | "clock"
  | "box"
  /** IDEA 工具窗标题栏的三个钮：最小化已有 minus，这里补最大化/还原两个框形。 */
  | "maximize"
  | "restore"
  /** Context compaction: two arrows pulled toward the rule (compress). */
  | "compress"
  | "bookmark"
  /** 会话「置顶」：Lucide pin（图钉）。bookmark 是书签/记忆语义，置顶别再借用。 */
  | "pin"
  /** 会话「归档」：Lucide archive（带盖收纳箱）。 */
  | "archive"
  /** 设置导航「皮肤」：Lucide shirt，皮肤=换装语义（bookmark 留给记忆项）。 */
  | "shirt"
  /** 顶栏「外观」快切：倾斜画板 + 圆点（对齐设置菜单里的画板图标）。 */
  /** 顶栏「外观」快切：调色板（三色点）。 */
  | "palette"
  | "canvas"
  /** Memory policy menu rows. */
  | "eye"
  | "ban"
  /** Left sidebar primary nav (`Sidebar.tsx`) — shapes copied verbatim from open-source sets. */
  | "newTask"
  | "autoTask"
  | "workshop"
  /** Sidebar space header / session row — Lucide originals (see PATHS). */
  | "refreshCw"
  | "ellipsis"
  /** 工作条「共消耗」前缀的菱形（对照参考图的 ◇）。 */
  | "diamond"
  /** Explore 组头：scan-search（四角扫描框 + 放大镜），live 时叠波纹 ping。 */
  | "scanSearch"
  /** Todos 组头：三行清单，前两行勾选，第三行未完成（纯文本行）。 */
  | "todoCheck"
  /** Memory 组头：思考气泡（大泡+两粒下沉点）。 */
  | "thought"
  /** Subagents 组头：git-fork 翻转 180°（一上两下分叉），与 Git 面板的 `git` 分支图标区分。 */
  | "subagents"
  /** General 子代理行：Lucide bot（方头机器人，与 explore 的放大镜区分）。 */
  | "bot"
  /** 专家包角色 glyph（packs/experts id 映射，见 subagent-expert-mark.ts）。 */
  | "code"
  | "bug"
  | "trendingUp"
  | "pieChart"
  | "barChart3"
  | "gamepad2"
  | "mic"
  | "shieldAlert"
  /** 顶栏通知入口：铃铛（待审批 / 计划 / 提问 / 模式切换 汇总在这里）。 */
  | "bell"
  | "building2"
  | "sigma"
  /** 图片预览工具栏：缩小（放大用已有的 `plus`）。 */
  | "minus"
  /** 收起态活动栏把手：六点点阵（原 `···` 的图形化，语义靠悬停展开的「工具」兜底）。 */
  | "dots"
  /** 顶栏产物入口：三层叠放切面（Lucide layers 原版路径，多路径走 ALT_GRID）。 */
  | "artifacts";

const PATHS: Record<IconName, string> = {
  shield: "M12 2.5 4 6v6c0 4.6 3.4 8.4 8 9.5 4.6-1.1 8-4.9 8-9.5V6l-8-3.5zM8.5 15.5v-7l7 7v-7",
  monitor: "M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5zM8 21h8M12 17v4",
  history: "M3 12a9 9 0 1 0 3-6.7M3 4v5h5M12 7v5l3 2",
  /** Skill: open book (distinct from `history` clock). */
  skill: "M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z",
  plus: "M12 5v14M5 12h14",
  send: "M22 2 11 13M22 2l-7 20-4-9-9-4 20-7z",
  "arrow-up": "M12 19V5M5 12l7-7 7 7",
  // Rendered by the dedicated listChecks branch below (multi-path SVG).
  listChecks: "",
  stop: "M6 6h12v12H6z",
  pause: "M10 8v8M14 8v8",
  chevron: "m9 6 6 6-6 6",
  check: "m5 12 5 5L20 7",
  x: "M18 6 6 18M6 6l12 12",
  terminal: "m4 17 6-6-6-6M12 19h8",
  file: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6",
  /** Commit node (JetBrains): line in, ring, line out. */
  commitNode: "M3 12h5.4M15.6 12H21M12 8.4a3.6 3.6 0 1 0 0 7.2 3.6 3.6 0 0 0 0-7.2z",
  // Rendered by the ALT_GRID branch below (brand fills, own grid).
  gitLogo: "",
  commitLogo: "",
  /** Lucide folder — file-tree rows (commit panel / git log details). */
  folder: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
  search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3",
  pencil: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z",
  plug: "M12 22v-5M9 8V2M15 8V2M18 8v5a6 6 0 0 1-12 0V8z",
  diff: "M12 3v18M3 12h18M3 6h6M3 18h6",
  copy: "M8 8h12v12H8zM4 16V4h12",
  warning: "M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
  refresh: "M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6",
  /** Lucide refresh-cw — 侧栏空间列表刷新（双弧双箭头），与原型槽位选定一致。 */
  refreshCw:
    "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5",
  /** Lucide ellipsis — 会话行「更多」：三点，不是三个空心小圈。 */
  ellipsis:
    "M12 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2M19 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2M5 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2",
  /** 菱形（消耗/额度前缀），单一闭合多边形，与参考图一致。 */
  diamond: "M12 3.2 20.8 12 12 20.8 3.2 12z",
  attach: "m21.4 11.05-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5",
  selection: "M4 7V4h3M17 4h3v3M20 17v3h-3M7 20H4v-3M8 12h8",
  event: "M13 2 3 14h9l-1 8 10-12h-9l1-8z",
  users: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75",
  download: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3",
  upload: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12",
  sparkles: "M9.9 2.5 11 6l3.1.9L11 7.8 9.9 11 9 7.8 5.9 6.9 9 6 9.9 2.5zM18 14l.9 2.7L21.6 18l-2.7.9L18 21.6l-.9-2.7L14.4 18l2.7-.9L18 14.4zM5 14l.7 2.1L7.8 17l-2.1.7L5 19.8l-.7-2.1L2.2 17l2.1-.7L5 14.3z",
  share: "M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8M16 6l-4-4-4 4M12 2v13",
  layers: "M4 6h16M7 12h10M10 18h4",
  // Rendered by the ALT_GRID branch below (multi-path, 24 grid).
  artifacts: "",
  pin: "",
  archive: "",
  /** Single todo log line (vs stacked `layers` on Todos group). */
  todoLine: "M4.5 12a2.5 2.5 0 1 1 5 0 2.5 2.5 0 0 1-5 0zM11.5 9.5h9M11.5 14.5h6.5",
  enter: "M9 14l-5-5 5-5M4 10h12a4 4 0 0 1 4 4v1",
  trash: "M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6",
  git: "M6 3v12M18 9a3 3 0 1 0-2.8-4H6M6 15a3 3 0 1 0 2.8 4H6",
  /** Subagents：Lucide git-fork 旋转 180°（原为两上一下汇聚，翻转后一上两下分叉，父→子语义）。 */
  subagents:
    "M12 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 15v-2c0-.6.4-1 1-1h10c.6 0 1 .4 1 1v2M12 9v3",
  /** Fork conversation：Lucide git-branch——一竖主干 + 上方节点引出一条弧分叉。
   *  和 `subagents`（git-fork 翻转成的一上两下）刻意不同：那个是父子代理，这个是分叉会话，
   *  小尺寸并排出现时不能长成同一个形状。 */
  branch: "M6 3v12M18 6a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9",
  /** Lucide bot：天线 + 方头 + 双眼，General 子代理 kind 徽标。 */
  bot: "M12 8V4H8M4 20v-8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2M2 14h2M20 14h2M15 13v2M9 13v2",
  /** 专家角色 glyph：Lucide 原版 24 网格描边。 */
  code: "m16 18 6-6-6-6M8 6l-6 6 6 6",
  bug: "m8 2 1.88 1.88M14.12 3.88 16 2M9 7.13v-1a3.003 3.003 0 1 1 6 0v1M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6M12 20v-9M6.53 9C4.6 8.8 3 7.1 3 5M6 13H2M9 16c-2.4 0-5-1.5-6-2M17 13h4M15 16c2.4 0 5-1.5 6-2M17.47 9C19.4 8.8 21 7.1 21 5",
  trendingUp: "M22 7l-8.5 8.5-5-5L2 17M16 7h6v6",
  pieChart: "M21.21 15.89A10 10 0 1 1 8 2.83M22 12A10 10 0 0 0 12 2v10z",
  barChart3: "M3 3v18h18M18 17V9M13 17V5M8 17v-3",
  gamepad2: "M6 12h4M8 10v4M15 13h.01M18 11h.01M17.32 5H6.68a4 4 0 0 0-3.978 3.59c-.006.052-.01.101-.017.152C2.604 9.416 2 14.456 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.414-1.414A2 2 0 0 1 9.828 16h4.344a2 2 0 0 1 1.414.586L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.545-.604-6.584-.685-7.258-.007-.05-.011-.1-.017-.151A4 4 0 0 0 17.32 5z",
  mic: "M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3zM19 10v2a7 7 0 0 1-14 0v-2M12 19v3",
  shieldAlert: "M12 2.5 4 6v6c0 4.6 3.4 8.4 8 9.5 4.6-1.1 8-4.9 8-9.5V6l-8-3.5zM12 8v4M12 16h.01",
  /** Lucide bell：铃身 + 下摆小口，和钉选/书签的轮廓不撞。 */
  bell: "M18 8a6 6 0 0 0-12 0c0 7-3 8-3 8h18s-3-1-3-8M13.73 21a2 2 0 0 1-3.46 0",
  building2: "M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18zM6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2M10 6h4M10 10h4M10 14h4M10 18h4",
  sigma: "M18 7V4H6l6 8-6 8h12v-3",
  minus: "M5 12h14",
  /** Panel + arrow: “open in external editor view”. */
  editorView: "M5 5h7v14H5zM14 9h5v10h-5zM17 6h3v3M16 13l4-4",
  /** External open (matches top-bar IDE launch arrow). */
  externalLaunch: "M6.5 17.5 17.5 6.5M9.5 6.5h8v8",
  message: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
  more: "M6 12a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3M12 12a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3M18 12a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3",
  /** 竖排三点（IDEA 的 ⋮）：工具窗/面板右端的批量动作入口。 */
  moreVertical:
    "M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2M12 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2M12 6a1 1 0 1 0 0-2 1 1 0 0 0 0 2",
  arrowRight: "M5 12h14M13 6l6 6-6 6",
  arrowLeft: "M19 12H5M11 18l-6-6 6-6",
  clock: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2",
  /** Side spill / read_tool_artifact result (not workspace source). */
  box: "M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16zM3.3 7l8.7 5 8.7-5M12 22V12",
  maximize: "M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z",
  restore: "M9 4h10a1 1 0 0 1 1 1v10M4 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1z",
  /** Compact row: 16-grid 原 glyph 放大到 24 网格（×1.5），保持左缘对齐。 */
  compress: "M7.5 3v7.5M7.5 3 4.5 6M7.5 3l3 3M16.5 21v-7.5M16.5 21l3-3M16.5 21l-3-3M3.75 12h16.5",
  bookmark: "M6 3.5h12a1 1 0 0 1 1 1V21l-7-4.2L5 21V4.5a1 1 0 0 1 1-1z",
  /** 设置导航「皮肤」：Lucide 原版 shirt（T 恤领口 + 衣身），24 网格描边。 */
  shirt:
    "M20.38 3.46 16 2a4 4 0 0 1-8 0L3.62 3.46a2 2 0 0 0-1.34 2.23l.58 3.47a1 1 0 0 0 .99.84H6v10c0 1.1.9 2 2 2h8a2 2 0 0 0 2-2V10h2.15a1 1 0 0 0 .99-.84l.58-3.47a2 2 0 0 0-1.34-2.23z",
  /** 顶栏「外观」快切：调色板（三色点），与「皮肤」的 T 恤组成一套换装语义。 */
  palette:
    "M12 2a10 10 0 1 0 0 20c1 0 1.75-.8 1.75-1.75 0-.45-.19-.85-.44-1.15-.29-.3-.44-.66-.44-1.13a1.66 1.66 0 0 1 1.67-1.67h2c3.05 0 5.56-2.5 5.56-5.55C22.1 5.8 17.5 2 12 2ZM8.6 7.6h.01M6.5 12.6h.01M11.2 17h.01",
  /** 顶栏「外观」快切（旧版画板图标，保留旧引用）。 */
  canvas:
    "M4.2 7.6 17.2 4.6 20.2 17.6 7.2 20.6ZM14.85 8.1a1.15 1.15 0 1 0 0 2.3 1.15 1.15 0 1 0 0-2.3",
  /** 记忆「开」行：读侧在注入。 */
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  /** 记忆「关」行：不读不写。 */
  ban: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM4.9 4.9l14.2 14.2",
  // Rendered by the ALT_GRID branch below (own grid / paint).
  collapseAll: "",
  expandAll: "",
  locate: "",
  vcsBranch: "",
  vcsFolder: "",
  vcsTag: "",
  newTask: "",
  autoTask: "",
  workshop: "",
  /** Explore 波纹搜索：纯放大镜（ChatGPT Searching 式），live 时镜心扩散波纹 ping。
   *  镜圆 r=8 与步骤行 `search` 图标同规格，保证组头视觉重量一致。 */
  scanSearch:
    "M18.5 10.5a8 8 0 1 1-16 0 8 8 0 0 1 16 0zM16.2 16.2l5.8 5.8",
  /** Todos：部分勾选清单——前两行勾，第三行未完成（纯文本行，与 plan 的全勾 listChecks 区分）。 */
  todoCheck: "m3 5.5 1.3 1.3L6.5 4.5M3 11.5l1.3 1.3L6.5 10.5M10 6h11M10 12h11M10 18h7",
  /** Memory：思考气泡——大泡 + 两粒下沉小点（渐远渐小）；live 时泡内三点 loading（CSS 驱动）。 */
  thought:
    "M7 17h-.5A4.5 4.5 0 0 1 7 8.2 5.5 5.5 0 0 1 17.5 9 4 4 0 0 1 17 17h-.5M8.9 19.5a.9.9 0 1 1-1.8 0 .9.9 0 1 1 1.8 0zM6.9 21.5a.6.6 0 1 1-1.2 0 .6.6 0 1 1 1.2 0z",
  // Rendered by the dedicated dots branch below (filled circles, no stroke).
  dots: "",
};

/** Sidebar primary nav icons keep their source grid & paint — never normalised into the 24-grid
 *  stroke set above: Bootstrap Icons (MIT) ship on a 16 grid as fills, Heroicons (MIT) strokes at
 *  1.5. Path data copied verbatim from those packages. */
const ALT_GRID: Partial<
  Record<IconName, { viewBox?: string; fill?: boolean; strokeWidth?: number; paths: { d: string; fillRule?: "evenodd" }[] }>
> = {
  /** 工具条 Git 入口徽标：三节点连线图（fill，1024 网格，路径原样拷贝）。 */
  gitLogo: {
    viewBox: "0 0 1024 1024",
    fill: true,
    paths: [
      {
        d: "M426.666667 234.666667C426.666667 152.32 359.68 85.333333 277.333333 85.333333S128 152.32 128 234.666667c0 68.352 46.421333 125.482667 109.184 143.146666 7.082667 50.474667 33.664 136.832 131.712 174.037334C469.333333 590.037333 469.333333 620.117333 469.333333 640v6.954667c-61.44 18.517333-106.666667 74.965333-106.666666 142.378666 0 82.346667 66.986667 149.333333 149.333333 149.333334s149.333333-66.986667 149.333333-149.333334c0-67.413333-45.226667-123.861333-106.666666-142.378666V640c0-19.882667 0-49.962667 100.437333-88.106667 98.048-37.205333 124.629333-123.562667 131.712-174.037333C849.578667 360.149333 896 303.018667 896 234.666667 896 152.32 829.013333 85.333333 746.666667 85.333333S597.333333 152.32 597.333333 234.666667c0 66.218667 43.605333 121.813333 103.424 141.354666-6.229333 31.36-24.106667 76.416-75.861333 96.085334-50.858667 19.285333-87.594667 40.661333-112.896 65.536-25.301333-24.874667-61.994667-46.250667-112.896-65.536-51.754667-19.669333-69.674667-64.725333-75.861333-96.085334C383.061333 356.48 426.666667 300.885333 426.666667 234.666667zM746.666667 170.666667c35.285333 0 64 28.714667 64 64S781.952 298.666667 746.666667 298.666667 682.666667 269.952 682.666667 234.666667 711.381333 170.666667 746.666667 170.666667z m-170.666667 618.666666c0 35.285333-28.714667 64-64 64s-64-28.714667-64-64 28.714667-64 64-64 64 28.714667 64 64zM277.333333 298.666667C242.048 298.666667 213.333333 269.952 213.333333 234.666667S242.048 170.666667 277.333333 170.666667 341.333333 199.381333 341.333333 234.666667 312.618667 298.666667 277.333333 298.666667z",
      },
    ],
  },
  /** 工具条提交入口徽标：圆环 + 左右横线（fill，1024 网格，路径原样拷贝）。 */
  commitLogo: {
    viewBox: "0 0 1024 1024",
    fill: true,
    paths: [
      {
        d: "M512 725.333333c-119.466667 0-213.333333-93.866667-213.333333-213.333333s93.866667-213.333333 213.333333-213.333333 213.333333 93.866667 213.333333 213.333333-93.866667 213.333333-213.333333 213.333333z m0-341.333333c-72.533333 0-128 55.466667-128 128s55.466667 128 128 128 128-55.466667 128-128-55.466667-128-128-128z",
      },
      {
        d: "M298.666667 554.666667H42.666667c-25.6 0-42.666667-17.066667-42.666667-42.666667s17.066667-42.666667 42.666667-42.666667h256c25.6 0 42.666667 17.066667 42.666666 42.666667s-17.066667 42.666667-42.666666 42.666667zM977.066667 554.666667h-256c-25.6 0-42.666667-17.066667-42.666667-42.666667s17.066667-42.666667 42.666667-42.666667h256c25.6 0 42.666667 17.066667 42.666666 42.666667s-17.066667 42.666667-42.666666 42.666667z",
      },
    ],
  },
  /** 面板头「全部折叠」：四箭头向中心收拢（IDEA 原版路径，1024 网格，fill）。 */
  collapseAll: {
    viewBox: "0 0 1024 1024",
    fill: true,
    paths: [
      {
        d: "M200.832 883.498667l135.338667-135.338667L426.666667 838.656V597.333333H185.344l90.496 90.496-135.338667 135.338667zM823.168 140.501333l-135.338667 135.338667L597.333333 185.344V426.666667h241.322667l-90.496-90.496 135.338667-135.338667zM597.333333 597.333333v241.322667l90.496-90.496 135.338667 135.338667 60.330667-60.330667-135.338667-135.338667L838.656 597.333333z m-170.666666-411.989333L336.170667 275.84 200.832 140.501333 140.501333 200.832l135.338667 135.338667L185.344 426.666667H426.666667z",
      },
    ],
  },
  /** 面板头「展开选中」：四箭头向外展开（IDEA 原版路径，1024 网格，fill）。 */
  expandAll: {
    viewBox: "0 0 1024 1024",
    fill: true,
    paths: [
      {
        d: "M670.165333 414.165333l135.338667-135.338666L896 369.322667V128h-241.322667l90.496 90.496-135.338666 135.338667z m75.008 391.338667L654.677333 896H896v-241.322667l-90.496 90.496-135.338667-135.338666-60.330666 60.330666z m-391.338666-195.669333l-135.338667 135.338666L128 654.677333V896h241.322667l-90.496-90.496 135.338666-135.338667zM278.826667 218.496L369.322667 128H128v241.322667l90.496-90.496 135.338667 135.338666 60.330666-60.330666z",
      },
    ],
  },
  /** 面板头「定位当前文件」：准星（圆环 + 四条刻度线向内穿过）。 */
  locate: {
    viewBox: "0 0 24 24",
    strokeWidth: 1.7,
    paths: [
      { d: "M12 6.2a5.8 5.8 0 1 0 0 11.6 5.8 5.8 0 0 0 0-11.6z" },
      { d: "M12 2.2v5.2M12 16.6v5.2M2.2 12h5.2M16.6 12h5.2" },
    ],
  },
  /** Git 日志树分支行：JetBrains 原版 vcs/branch.svg 的 Ψ 字形（16 网格，fill，路径原样拷贝）。 */
  vcsBranch: {
    viewBox: "0 0 16 16",
    fill: true,
    paths: [
      {
        d: "M12.1232 2.67714C11.7828 2.33692 11.3696 2.16676 10.8834 2.16676C10.3975 2.16676 9.98427 2.33682 9.64395 2.67714C9.30375 3.01737 9.13366 3.43051 9.13366 3.91672C9.13366 4.23268 9.21242 4.52588 9.37041 4.79626C9.52838 5.06666 9.74087 5.27787 10.0084 5.42971C10.0084 5.74567 9.98273 6.02377 9.93118 6.26375C9.87939 6.50373 9.79441 6.71478 9.67597 6.8972C9.55721 7.07953 9.43442 7.23436 9.30672 7.36203C9.17899 7.4897 8.99973 7.60961 8.76885 7.72208C8.538 7.83449 8.32366 7.92857 8.12624 8.00464C7.92881 8.08047 7.66288 8.17008 7.32869 8.27342C6.72097 8.46187 6.25317 8.63491 5.92501 8.793V4.26292C6.19238 4.11111 6.40507 3.89993 6.56303 3.62953C6.72097 3.35912 6.79995 3.06589 6.79995 2.74993C6.79995 2.26388 6.62988 1.85064 6.28956 1.51042C5.94937 1.17022 5.53623 1 5.05005 1C4.56383 1 4.15069 1.1701 3.81037 1.51042C3.47018 1.85064 3.29999 2.26388 3.29999 2.74993C3.29999 3.06589 3.37897 3.35912 3.5369 3.62953C3.69487 3.89993 3.90752 4.11111 4.17492 4.26292V11.7371C3.90752 11.8888 3.69487 12.1002 3.5369 12.3705C3.37897 12.641 3.29999 12.9343 3.29999 13.2501C3.29999 13.7362 3.47005 14.1494 3.81037 14.4896C4.15069 14.8298 4.56393 15 5.05005 15C5.53614 15 5.94937 14.8298 6.28956 14.4896C6.62979 14.1494 6.79995 13.7362 6.79995 13.2501C6.79995 12.9343 6.72097 12.641 6.56303 12.3705C6.40504 12.1002 6.19238 11.8888 5.92501 11.7371V11.5001C5.92501 11.0809 6.05109 10.7772 6.30323 10.5888C6.55537 10.4003 7.07035 10.1846 7.84823 9.94163C8.66867 9.68029 9.28553 9.43405 9.6987 9.20307C11.0598 8.43155 11.7464 7.17367 11.7585 5.42968C12.0261 5.27787 12.2386 5.06663 12.3965 4.79622C12.5544 4.52582 12.6335 4.23265 12.6335 3.91669C12.6336 3.4306 12.4634 3.01746 12.1232 2.67714Z",
      },
    ],
  },
  /** Git 日志树文件夹行：JetBrains 原版 nodes/folder.svg（16 网格，fill，路径原样拷贝）。 */
  vcsFolder: {
    viewBox: "0 0 16 16",
    fill: true,
    paths: [
      {
        d: "M1,13 L15,13 L15,4 L7.98457,4 L6.69633,2.71149 C6.22161957,2.28559443 5.61570121,2.03457993 4.97888,2 L1.05128,2 C1.02295884,2 1,2.02295884 1,2.05128 L1,13 Z",
      },
    ],
  },
  /** Git 日志树 tag 行：价签形（圆孔挖空，evenodd）；JetBrains 的 tag 图标藏在 git 插件里拿不到，先按官方风格绘制。 */
  vcsTag: {
    viewBox: "0 0 16 16",
    fill: true,
    paths: [
      {
        d: "M8.99 2.25h4.26c.28 0 .5.22.5.5v4.26c0 .13-.05.26-.15.35l-5.85 5.85c-.39.39-1.02.39-1.41 0L2.29 9.16a1 1 0 0 1 0-1.41l5.85-5.85c.09-.09.22-.15.35-.15ZM11.4 3.6a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3Z",
        fillRule: "evenodd",
      },
    ],
  },
  newTask: {
    viewBox: "0 0 16 16",
    fill: true,
    paths: [
      {
        d: "M15.502 1.94a.5.5 0 0 1 0 .706L14.459 3.69l-2-2L13.502.646a.5.5 0 0 1 .707 0l1.293 1.293zm-1.75 2.456-2-2L4.939 9.21a.5.5 0 0 0-.121.196l-.805 2.414a.25.25 0 0 0 .316.316l2.414-.805a.5.5 0 0 0 .196-.12l6.813-6.814z",
      },
      {
        d: "M1 13.5A1.5 1.5 0 0 0 2.5 15h11a1.5 1.5 0 0 0 1.5-1.5v-6a.5.5 0 0 0-1 0v6a.5.5 0 0 1-.5.5h-11a.5.5 0 0 1-.5-.5v-11a.5.5 0 0 1 .5-.5H9a.5.5 0 0 0 0-1H2.5A1.5 1.5 0 0 0 1 2.5z",
        fillRule: "evenodd",
      },
    ],
  },
  autoTask: {
    viewBox: "0 0 16 16",
    fill: true,
    paths: [
      { d: "M8.5 5.5a.5.5 0 0 0-1 0v3.362l-1.429 2.38a.5.5 0 1 0 .858.515l1.5-2.5A.5.5 0 0 0 8.5 9z" },
      {
        d: "M6.5 0a.5.5 0 0 0 0 1H7v1.07a7.001 7.001 0 0 0-3.273 12.474l-.602.602a.5.5 0 0 0 .707.708l.746-.746A6.97 6.97 0 0 0 8 16a6.97 6.97 0 0 0 3.422-.892l.746.746a.5.5 0 0 0 .707-.708l-.601-.602A7.001 7.001 0 0 0 9 2.07V1h.5a.5.5 0 0 0 0-1zm1.038 3.018a6 6 0 0 1 .924 0 6 6 0 1 1-.924 0M0 3.5c0 .753.333 1.429.86 1.887A8.04 8.04 0 0 1 4.387 1.86 2.5 2.5 0 0 0 0 3.5M13.5 1c-.753 0-1.429.333-1.887.86a8.04 8.04 0 0 1 3.527 3.527A2.5 2.5 0 0 0 13.5 1",
      },
    ],
  },
  /** 产物入口：三层叠放切面。语义是「一摞交付物」，与 Todos 共用的 `layers` 三横线区分开。 */
  artifacts: {
    paths: [
      { d: "M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" },
      { d: "m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" },
      { d: "m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" },
    ],
  },
  /** 图钉：圆头 + 底座 + 针尖，与 bookmark 的书签缺口一眼能分开。 */
  pin: {
    strokeWidth: 1.7,
    paths: [
      { d: "M12 17v5" },
      {
        d: "M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z",
      },
    ],
  },
  /** 收纳箱：盖子 + 箱体 + 拉手。 */
  archive: {
    strokeWidth: 1.7,
    paths: [
      { d: "M4 7v12a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V7" },
      { d: "M3 3h18v4H3z" },
      { d: "M10 11h4" },
    ],
  },
  workshop: {
    strokeWidth: 1.5,
    paths: [
      {
        d: "M3.75 6A2.25 2.25 0 0 1 6 3.75h2.25A2.25 2.25 0 0 1 10.5 6v2.25a2.25 2.25 0 0 1-2.25 2.25H6a2.25 2.25 0 0 1-2.25-2.25V6ZM3.75 15.75A2.25 2.25 0 0 1 6 13.5h2.25a2.25 2.25 0 0 1 2.25 2.25V18a2.25 2.25 0 0 1-2.25 2.25H6A2.25 2.25 0 0 1 3.75 18v-2.25ZM13.5 6a2.25 2.25 0 0 1 2.25-2.25H18A2.25 2.25 0 0 1 20.25 6v2.25A2.25 2.25 0 0 1 18 10.5h-2.25a2.25 2.25 0 0 1-2.25-2.25V6ZM13.5 15.75a2.25 2.25 0 0 1 2.25-2.25H18a2.25 2.25 0 0 1 2.25 2.25V18A2.25 2.25 0 0 1 18 20.25h-2.25A2.25 2.25 0 0 1 13.5 18v-2.25Z",
      },
    ],
  },
};

const SPARKLES_PATHS = [
  "M9.9 2.5 11 6l3.1.9L11 7.8 9.9 11 9 7.8 5.9 6.9 9 6 9.9 2.5z",
  "M18 14l.9 2.7L21.6 18l-2.7.9L18 21.6l-.9-2.7L14.4 18l2.7-.9L18 14.4z",
  "M5 14l.7 2.1L7.8 17l-2.1.7L5 19.8l-.7-2.1L2.2 17l2.1-.7L5 14.3z",
];

const LIST_CHECKS_PATHS = [
  "M8 6h13",
  "M8 12h13",
  "M8 18h9",
  "M3 6l1.2 1.2L6 5.4",
  "M3 12l1.2 1.2L6 11.4",
  "M3 18l1.2 1.2L6 17.4",
];

export function Icon({
  name,
  size = 14,
  className,
  fluid = false,
}: {
  name: IconName;
  size?: number;
  className?: string;
  /** Omit width/height so CSS (e.g. harness icon scale) controls size. */
  fluid?: boolean;
}) {
  const dim = fluid ? undefined : size;
  if (name === "listChecks") {
    return (
      <svg
        className={`icon ${className ?? ""}`.trim()}
        width={dim}
        height={dim}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {LIST_CHECKS_PATHS.map((d, i) => (
          // 后三条是对勾（前三是文本行）：live 时逐个描边点亮（.plan-ck，见 ui-styles.css）。
          <path key={i} d={d} className={i >= 3 ? `plan-ck ck${i - 2}` : undefined} />
        ))}
      </svg>
    );
  }

  if (name === "dots") {
    // 六点点阵：用 fill 圆点而不是描边路径（1.75 直径走 stroke 会只剩一根毛刺）。
    // 坐标按 15px 实渲染调过——点径约 2.2px、列距约 4.5px、行距约 3.5px；
    // 再压缩列距会黏成两列短线，看不出是点阵。
    return (
      <svg
        className={`icon dots ${className ?? ""}`.trim()}
        width={dim}
        height={dim}
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
      >
        {[6.4, 12, 17.6].map((cy) =>
          [8.4, 15.6].map((cx) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.75" />),
        )}
      </svg>
    );
  }

  if (name === "scanSearch") {
    return (
      <svg
        className={`icon scan-search ${className ?? ""}`.trim()}
        width={dim}
        height={dim}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d={PATHS.scanSearch} />
        {/* 波纹 ping：live 时由 CSS 驱动（nv-explore-ping），静止时 opacity 0。 */}
        <circle className="scan-ripple" cx="10.5" cy="10.5" r="10.5" strokeWidth="1.5" />
      </svg>
    );
  }

  if (name === "todoLine") {
    return (
      <svg
        className={`icon todo-line ${className ?? ""}`.trim()}
        width={dim}
        height={dim}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {/* todoCheck 的两行迷你版：上行带勾（当前项），下行纯文本。live 时勾描边画出（同 todos 语言）。 */}
        <path className="todo-ck ck1" d="m3 10 1.3 1.3L6.5 9" />
        <path d="M10.5 10h10M10.5 15.5h7.5" />
      </svg>
    );
  }

  if (name === "todoCheck") {
    return (
      <svg
        className={`icon todo-check ${className ?? ""}`.trim()}
        width={dim}
        height={dim}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {/* 两个对勾单独成 path：live 时由 CSS 描边画出（nv-todo-draw），静止时完整显示。 */}
        <path className="todo-ck ck1" d="m3 5.5 1.3 1.3L6.5 4.5" />
        <path className="todo-ck ck2" d="M3 11.5l1.3 1.3L6.5 10.5" />
        <path d="M10 6h11M10 12h11M10 18h7" />
      </svg>
    );
  }

  if (name === "thought") {
    return (
      <svg
        className={`icon thought ${className ?? ""}`.trim()}
        width={dim}
        height={dim}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {/* glyph 整体放大 15%：气泡轮廓留白多，原尺寸比相邻 gicon 小一圈。基准 (12,11.2) 保尾点不出网格。 */}
        <g transform="translate(12 11.2) scale(1.15) translate(-12 -11.2)">
          <path d={PATHS.thought} />
          {/* 泡内三点 loading：live 时由 CSS 驱动（nv-thought-dots），静止时 opacity 0。 */}
          <circle className="thought-dot d1" cx="9.5" cy="12.5" r="1" strokeWidth="1.4" />
          <circle className="thought-dot d2" cx="12.8" cy="12.5" r="1" strokeWidth="1.4" />
          <circle className="thought-dot d3" cx="16.1" cy="12.5" r="1" strokeWidth="1.4" />
        </g>
      </svg>
    );
  }

  if (name === "sparkles") {
    return (
      <svg
        className={`icon sparkle-star ${className ?? ""}`.trim()}
        width={dim}
        height={dim}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {SPARKLES_PATHS.map((d, i) => (
          <path key={i} d={d} />
        ))}
      </svg>
    );
  }

  const alt = ALT_GRID[name];
  if (alt) {
    return (
      <svg
        className={`icon ${className ?? ""}`.trim()}
        width={dim}
        height={dim}
        viewBox={alt.viewBox ?? "0 0 24 24"}
        fill={alt.fill ? "currentColor" : "none"}
        stroke={alt.fill ? "none" : "currentColor"}
        strokeWidth={alt.fill ? undefined : (alt.strokeWidth ?? 1.8)}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {alt.paths.map((p, i) => (
          <path key={i} d={p.d} fillRule={p.fillRule} />
        ))}
      </svg>
    );
  }

  return (
    <svg
      className={`icon ${className ?? ""}`}
      width={dim}
      height={dim}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
