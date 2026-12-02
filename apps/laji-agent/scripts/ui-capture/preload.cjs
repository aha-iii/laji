// Stub bridge for the UI capture harness (docs screenshots / renderer smoke).
// Exposes the same `window.nerve` surface as src/preload/index.ts, backed by
// fixtures instead of IPC, so the renderer can be rendered and photographed
// without a daemon, a workspace or the main process. Never shipped: this file is
// only loaded by scripts/ui-capture/main.cjs.
const { contextBridge } = require("electron");

const scenario = process.env.NERVE_UI_SCENARIO ?? "home";

// ---------------------------------------------------------------------------
// `image` scenario fixture: a real PNG, encoded here so the image document's
// zoom / pan can be exercised without a workspace on disk. Pure JS (zlib +
// table CRC) to keep the harness dependency-free.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function checkerPng(width, height) {
  const zlib = require("node:zlib");
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let o = 0;
  for (let y = 0; y < height; y += 1) {
    raw[o] = 0;
    o += 1;
    for (let x = 0; x < width; x += 1) {
      const dark = ((x >> 5) + (y >> 5)) & 1;
      raw[o] = dark ? 48 : 196;
      raw[o + 1] = dark ? 96 : 208;
      raw[o + 2] = dark ? 176 : 132;
      o += 3;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const WORKSPACE = { path: "/home/dev/projects/laji", name: "laji", lastOpenedMs: Date.now() - 3_600_000 };
const SECOND_WORKSPACE = { path: "/home/dev/projects/nerve-waf", name: "nerve-waf", lastOpenedMs: Date.now() - 86_400_000 };

const SETTINGS = {
  provider: "anthropic",
  modelId: "claude-sonnet-4-5",
  baseUrl: "",
  presets: ["openai_compatible/gpt-4o-mini"],
  defaultMode: "ask",
  daemonPath: "",
  autoStartDaemon: true,
  theme: process.env.NERVE_UI_THEME === "light" ? "light" : "dark",
  locale: process.env.NERVE_UI_LOCALE ?? "zh-CN",
  // 皮肤截图的开关：NERVE_UI_SKIN 指定皮肤 id（terminal / whale-pond / …），缺省 default
  workbenchSkin: process.env.NERVE_UI_SKIN || "default",
  historyLimit: 50,
};

const RUNS = [
  {
    runId: "5c1f0f7a-11a1-4e39-9f5a-9c2f6a1b0001",
    prompt: "为 apply_patch 增加 hunk 冲突的模糊回退并补测试",
    title: "为 apply_patch 增加 hunk 冲突的模糊回退并补测试",
    status: "executing",
    createdAtMs: Date.now() - 90_000,
    parentRunId: null,
    mode: "ask",
    modelId: "anthropic/claude-sonnet-4-5",
    workspaceRoot: WORKSPACE.path,
  },
  {
    runId: "5c1f0f7a-11a1-4e39-9f5a-9c2f6a1b0002",
    prompt: "总结 daemon 的事件流不变量",
    title: "总结 daemon 的事件流不变量",
    status: "completed",
    createdAtMs: Date.now() - 5_400_000,
    parentRunId: null,
    mode: "plan",
    modelId: "anthropic/claude-sonnet-4-5",
    workspaceRoot: WORKSPACE.path,
  },
  {
    runId: "5c1f0f7a-11a1-4e39-9f5a-9c2f6a1b0003",
    prompt: "修复 L7 规则包加载时的路径越界告警",
    title: "修复 L7 规则包加载时的路径越界告警",
    status: "failed",
    createdAtMs: Date.now() - 2 * 86_400_000,
    parentRunId: null,
    mode: "auto",
    modelId: "openai_compatible/gpt-4o-mini",
    workspaceRoot: SECOND_WORKSPACE.path,
  },
];

const RESULTS = {
  // 创意工坊 fixture：一个「什么都带」的已装插件，用来核对详情弹层的分组卡片。
  "plugins:list": {
    installRoot: "/home/dev/.config/Laji/plugins",
    registryPath: "/home/dev/.config/Laji/plugins-registry.json",
    plugins: [
      {
        id: "com.nerve.whale-pond",
        name: "鲸鱼池",
        version: "1.4.0",
        description: "把一头鲸放进侧边栏，顺带带来专家、规则和启动动画。",
        path: "/home/dev/.config/Laji/plugins/com.nerve.whale-pond/1.4.0",
        enabled: true,
        installedAt: "2026-10-20T09:00:00.000Z",
        skillCount: 2,
        mcpCount: 1,
        ruleCount: 1,
        workbenchCount: 1,
        workbenchTitles: ["鲸鱼池"],
        workbenchSkins: ["whale"],
        workbenchTrusted: true,
        contextLayerCount: 1,
        expertCount: 1,
        introCount: 1,
        items: [
          {
            kind: "skill",
            name: "whale-watch",
            description: "盯住鲸鱼出没：按潮汐和季节给观测建议。",
            ref: "skills/whale-watch/SKILL.md",
          },
          {
            kind: "skill",
            name: "tide-table",
            description: "查任意港口的潮汐表，转成可读的行程。",
            ref: "skills/tide-table/SKILL.md",
          },
          {
            kind: "expert",
            name: "鲸类学家",
            description: "解释鲸鱼行为，顺便纠正纪录片里的常见误读。",
            ref: "whale-biologist",
          },
          { kind: "mcp", name: "whale-pond", description: "", ref: "http://127.0.0.1:8791/mcp" },
          {
            kind: "rule",
            name: "whale pool",
            description: "池子里永远有一头鲸，别问为什么。",
            ref: "rules/whale_pool.md",
          },
          { kind: "contextLayer", name: "海洋纪事", description: "近十年的鲸类观测记录。", ref: "ocean-notes" },
          { kind: "workbench", name: "鲸鱼池", description: "", ref: "index.html" },
          { kind: "skin", name: "whale", description: "", ref: "com.nerve.whale-pond" },
          { kind: "intro", name: "入海", description: "", ref: "ocean-dive" },
        ],
      },
      {
        id: "com.nerve.laji-pet",
        name: "桌宠",
        version: "0.6.2",
        description: "一个会跟着你写代码发牢骚的桌面宠物。",
        path: "/home/dev/.config/Laji/plugins/com.nerve.laji-pet/0.6.2",
        enabled: false,
        installedAt: "2026-09-02T11:20:00.000Z",
        skillCount: 0,
        mcpCount: 0,
        ruleCount: 0,
        workbenchCount: 0,
        workbenchTitles: [],
        workbenchSkins: [],
        contextLayerCount: 0,
        expertCount: 0,
        introCount: 0,
        items: [{ kind: "app", name: "桌宠", description: "", ref: "pet.exe" }],
      },
    ],
  },
  // visual-plugins reloads this on mount/install; an absent stub used to throw
  // "plugins is not iterable" in every harness run.
  "plugins:workbench": [],
  // useEditorWindows destructures this; a null reply throws on mount.
  "editor:list": { workspaces: [], activeId: null },
  // Sources dialog reads this on open; the official row is implicit (builtin).
  "plugins:sourcesList": {
    sources: [
      { name: "DSH 插件市场", url: "https://cdn.dsh.so/market/index.json", enabled: true },
      {
        name: "AstrBot 插件集合",
        url: "https://cdn.jsdelivr.net/gh/AstrBotDevs/AstrBot_Plugins_Collection@main/plugins.json",
        enabled: true,
      },
      {
        name: "PluginHub",
        url: "file:///C:/Users/EDY/AppData/Local/laji-dev/packs/pluginhub/index.json",
        enabled: true,
        builtin: true,
      },
    ],
  },
  "plugins:market": {
    catalog: "mixed",
    // Multi-source breakdown so the 来源 panel can be captured with a healthy
    // source, an offline-cache source and a failing one.
    remote: {
      url: "https://raw.githubusercontent.com/laji/plugins/main/pluginhub/index.json",
      ok: true,
      fetchedAt: "2026-10-31T01:00:00.000Z",
      fromCache: false,
      error: null,
      pluginCount: 3,
      sources: [
        {
          name: "DSH 插件市场",
          url: "https://cdn.dsh.so/market/index.json",
          ok: true,
          fromCache: false,
          error: null,
          pluginCount: 10219,
          fetchedAt: "2026-10-31T03:50:00.000Z",
        },
        {
          name: "AstrBot 插件集合",
          url: "https://cdn.jsdelivr.net/gh/AstrBotDevs/AstrBot_Plugins_Collection@main/plugins.json",
          ok: true,
          fromCache: false,
          error: null,
          pluginCount: 1332,
          fetchedAt: "2026-10-31T03:50:00.000Z",
        },
        {
          name: "PluginHub",
          url: "file:///C:/Users/EDY/AppData/Local/laji-dev/packs/pluginhub/index.json",
          ok: true,
          fromCache: false,
          error: null,
          pluginCount: 5,
          fetchedAt: "2026-10-31T03:50:00.000Z",
        },
      ],
    },
    plugins: [
      {
        id: "com.nerve.intro-video",
        name: "开场动画",
        description: "启动时放一段手绘开场，三秒后自动进主界面。",
        category: "外观",
        version: "1.0.3",
        kind: ["启动动画"],
        trust: "L1",
        featured: false,
        publisher: "Nerve",
        permissions: [],
        catalog: "bundled",
        dir: "/home/dev/laji/packs/plugins/intro-video",
        downloads: 0,
        homepage: "",
      },
      {
        id: "com.corp.timeline-bridge",
        name: "时间线桥接",
        description: "把工单时间线映射到任务卡片。",
        category: "效率",
        version: "0.9.2",
        kind: ["界面扩展"],
        trust: "L2",
        featured: true,
        publisher: "内部团队",
        permissions: [],
        catalog: "remote",
        source: "AstrBot 插件集合",
        dir: "",
        downloads: 0,
        homepage: "",
      },
      {
        id: "com.corp.spec-check",
        name: "规格书校验",
        description: "交付前检查文档字段完整性与命名规范。",
        category: "文档",
        version: "1.1.0",
        kind: ["规则"],
        trust: "L2",
        featured: false,
        publisher: "内部团队",
        permissions: [],
        catalog: "remote",
        source: "AstrBot 插件集合",
        dir: "",
        downloads: 0,
        homepage: "",
      },
    ],
  },
  "app:info": {
    version: "0.1.0",
    electron: process.versions.electron,
    platform: process.platform,
    packaged: false,
    userDataDir: "/home/dev/.config/Laji",
    daemonLauncher: "/home/dev/projects/laji/target/release/laji daemon start",
    endpointFile: "/run/user/1000/laji/daemon.endpoint",
  },
  "files:readBlob": { mimeType: "image/png", dataBase64: checkerPng(720, 460).toString("base64") },
  "workspace:state": {
    current: WORKSPACE,
    recent: [WORKSPACE, SECOND_WORKSPACE],
    // Required by DesktopWorkspaceState; without it the sidebar "+" popover throws while reading it.
    toolDefaultsByPath: {},
    session: { mode: "ask", modelId: null, parentRunId: null, selectedSessionRootRunId: null },
  },
  "runs:list": RUNS,
  // Git tool window + topbar branch widget fixtures: enough history for the log,
  // the graph, the ref chips and the Local/Remote branch tree.
  "git:log": {
    isRepo: true,
    branch: "feat/git-tool-window",
    localBranches: ["develop", "feat/git-tool-window", "main", "release/1.2"],
    remoteBranches: ["origin/develop", "origin/feat/git-tool-window", "origin/main"],
    // Tags render as their own section under the branch tree (IDEA-ish "Tags" node list).
    tags: ["v1.2.0", "v1.1.4", "v1.0.0"],
    aheadCount: { "feat/git-tool-window": 3, main: 2 },
    commits: [
      {
        hash: "9f4c2ab7d10e5c3a8b6f0d1e2c3a4b5d6e7f8091",
        short: "9f4c2ab",
        author: "Lu Jun",
        date: new Date(Date.now() - 32 * 60_000).toISOString(),
        refs: ["HEAD -> feat/git-tool-window", "origin/feat/git-tool-window"],
        // Local commit not yet pushed → green dot in the log (IDEA shows it as a branch tip).
        unpushed: true,
        subject: "feat(git): 顶栏分支切换器 + 智能检出三选一",
        files: [
          { status: "M", path: "apps/laji-agent/src/renderer/components/BranchSwitcher.tsx" },
          { status: "M", path: "apps/laji-agent/src/renderer/components/GitLogTab.tsx" },
          { status: "M", path: "apps/laji-agent/src/renderer/app.css" },
          { status: "A", path: "apps/laji-agent/test/git-tool-window.test.ts" },
        ],
      },
      {
        hash: "3c7d1e0f5a9b8c2d4e6f1a3b5c7d9e0f1a2b3c4d",
        short: "3c7d1e0",
        author: "Lu Jun",
        date: new Date(Date.now() - 4 * 3_600_000).toISOString(),
        refs: ["main"],
        subject: "refactor(git-diff): gitRun 惰性构建参数，校验失败返回 ok:false",
        files: [
          { status: "M", path: "apps/laji-agent/src/main/git-diff.ts" },
          { status: "M", path: "apps/laji-agent/src/main/ipc.ts" },
        ],
      },
      {
        hash: "b81a4f6c2d3e5f708192a3b4c5d6e7f8091a2b3c",
        short: "b81a4f6",
        author: "Dana Wu",
        date: new Date(Date.now() - 26 * 3_600_000).toISOString(),
        refs: ["tag: v1.2.0", "origin/main", "tag: v1.2.0-rc1", "release/1.2"],
        unpushed: false,
        subject: "chore(release): 1.2.0",
        files: [{ status: "M", path: "apps/laji-agent/package.json" }],
      },
      {
        hash: "5d2e7f9a1b3c4d6e8f0a1b2c3d4e5f60718293a4",
        short: "5d2e7f9",
        author: "Dana Wu",
        date: new Date(Date.now() - 3 * 86_400_000).toISOString(),
        refs: ["origin/develop", "develop"],
        subject: "fix(terminal): 恢复会话时重放滚屏缓冲",
        files: [
          { status: "M", path: "apps/laji-agent/src/renderer/components/TerminalTab.tsx" },
          { status: "D", path: "apps/laji-agent/src/renderer/legacy/pty-bridge.ts" },
        ],
      },
      {
        hash: "1a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a10",
        short: "1a9b8c7",
        author: "Lu Jun",
        date: new Date(Date.now() - 6 * 86_400_000).toISOString(),
        refs: [],
        subject: "feat(panel): 底部抽屉泊底布局 + 全宽覆盖",
        files: [
          { status: "A", path: "apps/laji-agent/src/renderer/components/PanelDrawer.tsx" },
          { status: "M", path: "apps/laji-agent/src/renderer/components/PanelView.tsx" },
        ],
      },
    ],
  },
  "git:diff": {
    path: "apps/laji-agent/src/renderer/app.css",
    original: "/* before */\n.nd-log-commit {\n  display: flex;\n}\n",
    modified: "/* after */\n.nd-log-commit {\n  display: grid;\n  grid-template-columns: minmax(140px, 1fr) minmax(0, 24%) 130px 96px;\n}\n",
  },
  // Commit tab fixture: staged/worktree modifications + untracked files across dirs,
  // mirroring the IDE's Changes / Unversioned Files split.
  "git:status": {
    isRepo: true,
    branch: "feat/git-tool-window",
    changes: [
      { path: "server/recloud-one-job/recloud-one-job-starter/src/main/java/aaa.txt", status: " M" },
      { path: "server/recloud-one-core/src/main/java/recloud/one/core/metrics/DataSourceMetricsRegistry.java", status: "M " },
      { path: "server/recloud-one-meta/src/main/java/recloud/one/meta/MetaAttribute.java", status: "M " },
      { path: "server/recloud-one-meta/src/main/java/recloud/one/meta/MetaAttributeConverter.java", status: "A " },
      { path: ".workbuddy/memory/2026-10-15.md", status: "??" },
      { path: ".laji/scratch/20261011-doubao-reboot-probe.ps1", status: "??" },
      { path: ".laji/scratch/20261011-doubao-yearly-restart.xml", status: "??" },
      { path: ".laji/tool-results/4c24eb/call_00_a0MqQyUC9R2nXEfQZq998224.json", status: "??" },
      { path: ".workbuddy/scratch/dup-repro/DupRepro$Rec.class", status: "??" },
    ],
  },
  "git:branchCreate": { ok: true },
  "git:tagCreate": { ok: true },
  "git:checkout": { ok: true },
  "git:push": { ok: true },
  "git:resetMixed": { ok: true },
  "git:dropCommit": { ok: true },
  "git:squashCommit": { ok: true },
  "git:rewordCommit": { ok: true },
  // Squash badge fixture: the newest commit is a squash result; hovering the badge
  // lists the folded commits (10 → 8 shown + "… and 2 more").
  "git:squashUndoInfo": {
    found: true,
    branch: "feat/git-tool-window",
    headBefore: "9f4c2ab7d10e5c3a8b6f0d1e2c3a4b5d6e7f8091",
    headShort: "9f4c2ab",
    ts: new Date(Date.now() - 32 * 60_000).toISOString(),
    result: "9f4c2ab7d10e5c3a8b6f0d1e2c3a4b5d6e7f8091",
    folded: [
      { subject: "feat(git): 顶栏分支切换器 + 智能检出三选一" },
      { subject: "fix(git): squash 后刷新日志不丢选中行" },
      { subject: "chore(git): 补 squash 撤销记录的单测" },
      { subject: "fix(git-diff): reset --hard 前先暂存未提交改动" },
      { subject: "test(git): 记录文件缺失时从 reflog 推断撤销点" },
      { subject: "docs(git): 注释说明 reflog 无法恢复被折叠提交" },
      { subject: "fix(git): 撤销压缩重复执行保持幂等" },
      { subject: "chore(git): 压缩弹窗改为多行文本框" },
      { subject: "fix(git): 旧版本无记录文件的压缩提交也能识别" },
      { subject: "chore(release): 同步版本号" },
    ],
  },
  "git:rollbackFiles": { ok: true },
  "git:deleteFiles": { ok: true },
  "git:addFiles": { ok: true },
  "git:ignoreAdd": { ok: true },
  "git:diffPatch": { ok: true, patch: "diff --git a/aaa.txt b/aaa.txt\n--- a/aaa.txt\n+++ b/aaa.txt\n" },
  // Push dialog fixture: bodies exercise the IDEA-style middle message pane
  // (one multi-paragraph body, one single-line, one empty).
  "git:pushPreview": {
    branch: "bugfix/6.0-brokererror-jameslu",
    hasUpstream: true,
    commits: [
      {
        hash: "a9b0c1d2e95f",
        subject: "fix: 修复单元测试断言失败问题",
        body: "fix: 修复单元测试断言失败问题\n\nQueryHelper 在空结果集时返回 null 而不是空列表，\n导致上游 NPE；统一改为返回不可变空列表。",
        files: [
          { status: "M", path: "src/main/java/recloud/one/core/query/QueryHelper.java" },
          { status: "M", path: "src/test/java/recloud/one/core/query/QueryHelperTest.java" },
        ],
      },
      {
        hash: "6a14003c36f1",
        subject: "fix: [13726]修复导出自定义字段不生效的问题",
        body: "fix: [13726]修复导出自定义字段不生效的问题",
        files: [{ status: "M", path: "src/server/recloud-one-service-api/src/main/java/recloud/one/service/api/excel/ExportService.java" }],
      },
      {
        hash: "19cfed0fc62",
        subject: "bugfix/5.8.2修复poi升级依赖冲突",
        body: "",
        files: [{ status: "M", path: "pom.xml" }],
      },
    ],
  },
  // Commit-dialog history popup fixture (IDEA Ctrl+M), newest first.
  "git:messageHistory": [
    "fix: <145791> 模板导入同一实体配置多条重复记录检测时报错\"查找到多条数据\"",
    "fix(excel-import): 修复字段映射批量执行复用 QuerySqlBuilder 导致 SQL 条件残留、查询报列不存在",
    "fix(security): 角色权限缓存加载时对重复字符串去重，缓解堆 OOM",
    "fix(query): 修复导出报错的问题",
    "fix(query): #145247 修复 extendConditions 中 JSON null 被误当作有效过滤值",
    "fix(export): 修复导出开始时间没有问题",
    "fix(export): 修复导出状态、失败通知与导出全部行数上限，新增 ExportFileStatusHelper.status",
  ],
  "settings:get": SETTINGS,
  "secrets:status": { present: true, encryptionAvailable: true },
  "daemon:tools": {
    tools: [],
    mcpServers: [{ name: "github", remote_name: "github-mcp", remote_version: "1.4.0", tool_count: 9, error: "" }],
  },
  "files:read": {
    path: "crates/laji-edit/src/fuzzy.rs",
    content: [
      "/// Three-stage fuzzy fallback for `apply_patch` hunks.",
      "pub fn match_hunk(haystack: &str, needle: &str) -> Option<Match> {",
      "    if let Some(exact) = unique_substring(haystack, needle) {",
      "        return Some(Match::exact(exact));",
      "    }",
      "    if let Some(trimmed) = unique_ignoring_trailing_ws(haystack, needle) {",
      "        return Some(Match::fuzzy(trimmed, Strategy::TrailingWhitespace));",
      "    }",
      "    unique_by_similarity(haystack, needle, SIMILARITY_THRESHOLD)",
      "}",
    ].join("\n"),
    sizeBytes: 420,
    truncated: false,
    binary: false,
  },
  "files:search": [],
  "files:tree": [
    { name: "crates", path: "crates", kind: "dir", ignored: false },
    { name: "apps", path: "apps", kind: "dir", ignored: false },
    { name: "target", path: "target", kind: "dir", ignored: true },
    { name: "Cargo.toml", path: "Cargo.toml", kind: "file", ignored: false },
    { name: "README.md", path: "README.md", kind: "file", ignored: false },
  ],
  "terminal:create": { ok: false, error: "node-pty is not loaded in the capture harness", hint: "npm run rebuild:native" },
};

// --- NERVE_UI_CONFLICT=1 ---------------------------------------------------
// An unmerged index, so the capture harness can walk IDEA's Conflicts dialog
// into the three-way merge editor without a real repo. The three file bodies are
// shaped on purpose to exercise every band the merge editor can draw:
//   · a green theirs-only change (version "1.0" -> "2.0")
//   · a blue ours-only change (TIMEOUT_SECONDS 30 -> 60)
//   · an identical insert on both sides (collapses, no badge)
//   · conflict 1: both sides replaced one line (1 row vs 1 row)
//   · conflict 2: ours 3 rows vs theirs 2 rows  → filler row in the theirs pane
//   · conflict 3: ours 3 rows vs theirs 4 rows  → filler row in the result pane
if (process.env.NERVE_UI_CONFLICT === "1") {
  const BASE_JAVA = [
    "package com.rektec.srv;",
    "",
    "import java.util.List;",
    "import java.util.Map;",
    "",
    "public class WorkorderService {",
    "    private static final int TIMEOUT_SECONDS = 30;",
    "",
    "    public String version() {",
    '        return "1.0";',
    "    }",
    "",
    "    public List<String> tags(Map<String, String> ctx) {",
    '        return List.of("srv", "order");',
    "    }",
    "",
    "    public void submit(String id) {",
    "        validate(id);",
    '        System.out.println("submit " + id);',
    "    }",
    "",
    "    private void validate(String id) {",
    "        if (id == null) {",
    '            throw new IllegalArgumentException("id");',
    "        }",
    "    }",
    "}",
  ].join("\n");

  const OURS_JAVA = [
    "package com.rektec.srv;",
    "",
    "import java.util.List;",
    "import java.util.Map;",
    "import java.util.Objects;",
    "",
    "public class WorkorderService {",
    "    private static final int TIMEOUT_SECONDS = 60;",
    "",
    "    public String version() {",
    '        return "1.0";',
    "    }",
    "",
    "    public List<String> tags(Map<String, String> ctx) {",
    '        return List.of("srv", "order", "ours");',
    "    }",
    "",
    "    public void submit(String id) {",
    "        validate(id);",
    '        LOG.info(() -> "submit " + id);',
    "        audit(id);",
    "    }",
    "",
    "    private void validate(String id) {",
    "        if (id == null || id.isBlank()) {",
    '            throw new IllegalArgumentException("blank id");',
    "        }",
    "    }",
    "}",
  ].join("\n");

  const THEIRS_JAVA = [
    "package com.rektec.srv;",
    "",
    "import java.util.List;",
    "import java.util.Map;",
    "import java.util.Objects;",
    "",
    "public class WorkorderService {",
    "    private static final int TIMEOUT_SECONDS = 30;",
    "",
    "    public String version() {",
    '        return "2.0";',
    "    }",
    "",
    "    public List<String> tags(Map<String, String> ctx) {",
    '        return List.of("srv", "order", "theirs");',
    "    }",
    "",
    "    public void submit(String id) {",
    "        submitInternal(id);",
    '        System.out.println("submitted " + id);',
    "    }",
    "",
    "    private void validate(String id) {",
    "        if (id == null) {",
    '            throw new IllegalArgumentException("id is required");',
    "        }",
    '        LOG.warn(() -> "validate " + id);',
    "    }",
    "}",
  ].join("\n");

  // git merge-file's view of the same three versions: only 3 real conflicts —
  // TIMEOUT is an ours-only change (auto-merged), version() is theirs-only.
  const MERGED_JAVA = [
    "package com.rektec.srv;",
    "",
    "import java.util.List;",
    "import java.util.Map;",
    "import java.util.Objects;",
    "",
    "public class WorkorderService {",
    "    private static final int TIMEOUT_SECONDS = 60;",
    "",
    "    public String version() {",
    '        return "2.0";',
    "    }",
    "",
    "    public List<String> tags(Map<String, String> ctx) {",
    "<<<<<<< ours",
    '        return List.of("srv", "order", "ours");',
    "||||||| base",
    '        return List.of("srv", "order");',
    "=======",
    '        return List.of("srv", "order", "theirs");',
    ">>>>>>> theirs",
    "    }",
    "",
    "    public void submit(String id) {",
    "<<<<<<< ours",
    "        validate(id);",
    '        LOG.info(() -> "submit " + id);',
    "        audit(id);",
    "||||||| base",
    "        validate(id);",
    '        System.out.println("submit " + id);',
    "=======",
    "        submitInternal(id);",
    '        System.out.println("submitted " + id);',
    ">>>>>>> theirs",
    "    }",
    "",
    "    private void validate(String id) {",
    "<<<<<<< ours",
    "        if (id == null || id.isBlank()) {",
    '            throw new IllegalArgumentException("blank id");',
    "        }",
    "||||||| base",
    "        if (id == null) {",
    '            throw new IllegalArgumentException("id");',
    "        }",
    "=======",
    "        if (id == null) {",
    '            throw new IllegalArgumentException("id is required");',
    "        }",
    '        LOG.warn(() -> "validate " + id);',
    ">>>>>>> theirs",
    "    }",
    "}",
  ].join("\n");

  const CONFLICT_FILES = [
    { status: "UU", path: "src/main/java/com/rektec/srv/WorkorderService.java" },
    { status: "UU", path: "src/server/pom.xml" },
    { status: "AA", path: "docs/api/workorder.md" },
  ];

  RESULTS["git:checkout"] = {
    ok: false,
    error: "error: you need to resolve your current index first\nsrc/server/pom.xml: needs merge",
  };
  RESULTS["git:unmergedFiles"] = { ok: true, files: CONFLICT_FILES };
  // Conflict origin — the Smart Checkout stash pop case: the right pane holds the
  // user's own uncommitted edits from the branch they left, NOT the other branch.
  RESULTS["git:conflictSource"] = {
    kind: "stash",
    branch: "bug/5.3.3.8-log4j",
    other: null,
    subject: "laji smart-checkout origin/bug/5.3.3.8-log4j",
    stashOn: "release/6.0-test",
  };
  // LCS-based side hunks (0-based half-open), mirroring what the real main
  // process derives from `git diff --no-index -U0` for the fixture content.
  const sideHunks = (A, B) => {
    const n = A.length;
    const m = B.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const out = [];
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && A[i] === B[j]) {
        i += 1;
        j += 1;
        continue;
      }
      const b0 = i;
      const s0 = j;
      while (i < n || j < m) {
        if (i < n && j < m && A[i] === B[j]) break;
        if (i < n && (j >= m || dp[i + 1][j] >= dp[i][j + 1])) i += 1;
        else j += 1;
      }
      out.push({ b0, b1: i, s0, s1: j });
    }
    return out;
  };
  const BASE_L = BASE_JAVA.split("\n");
  RESULTS["git:conflictVersions"] = {
    base: BASE_JAVA,
    ours: OURS_JAVA,
    theirs: THEIRS_JAVA,
    merged: MERGED_JAVA,
    oursHunks: sideHunks(BASE_L, OURS_JAVA.split("\n")),
    theirsHunks: sideHunks(BASE_L, THEIRS_JAVA.split("\n")),
  };
  RESULTS["git:resolveConflict"] = { ok: true };
  RESULTS["git:markResolved"] = { ok: true };
  RESULTS["git:writeConflictResolution"] = { ok: true };
}

const REVIEW_EVENT = {
  type: "openRunReview",
  title: "审查变更 · 为 apply_patch 增加 hunk 冲突的模糊回退并补测试",
  runId: RUNS[0].runId,
  files: [
    {
      path: "crates/laji-edit/src/fuzzy.rs",
      original: [
        "pub fn fuzzy(haystack: &str, needle: &str) -> Option<Match> {",
        "    if let Some(exact) = exact_line(haystack, needle) {",
        "        return Some(Match::exact(exact));",
        "    }",
        "    if let Some(trimmed) = unique_ignoring_trailing_ws(haystack, needle) {",
        "        return Some(Match::fuzzy(trimmed, Strategy::TrailingWhitespace));",
        "    }",
        "    unique_by_similarity(haystack, needle, SIMILARITY_THRESHOLD)",
        "}",
      ].join("\n"),
      modified: [
        "pub fn fuzzy(haystack: &str, needle: &str) -> Option<Match> {",
        "    if let Some(exact) = exact_line(haystack, needle) {",
        "        return Some(Match::exact(exact));",
        "    }",
        "    if let Some(trimmed) = unique_ignoring_trailing_ws(haystack, needle) {",
        "        return Some(Match::fuzzy(trimmed, Strategy::TrailingWhitespace));",
        "    }",
        "    if let Some(reindented) = unique_ignoring_indent(haystack, needle) {",
        "        // 替换文本按目标缩进重排，避免把 4 空格补丁写进 tab 缩进的文件。",
        "        return Some(Match::fuzzy(reindented, Strategy::Indent));",
        "    }",
        "    unique_by_similarity(haystack, needle, SIMILARITY_THRESHOLD)",
        "}",
      ].join("\n"),
      addedLines: 4,
      removedLines: 0,
    },
    {
      path: "apps/laji-agent/src/renderer/app.css",
      original: [
        ".nd-tree-row {",
        "  height: 22px;",
        "  padding-left: calc(8px + var(--tree-indent, 0px));",
        "}",
        "",
        ".nd-tree-row.is-active {",
        "  background: var(--vsc-row-selected);",
        "}",
      ].join("\n"),
      modified: [
        ".nd-tree-row {",
        "  height: 22px;",
        "  padding-left: calc(8px + var(--tree-indent, 0px));",
        "  background-image: linear-gradient(var(--vsc-tree-guide), var(--vsc-tree-guide));",
        "}",
        "",
        ".nd-tree-row.is-active {",
        "  background: var(--vsc-row-selected);",
        "}",
        "",
        ".nd-tree-row:focus-within.is-active {",
        "  background: var(--vsc-row-selected-focus);",
        "  color: var(--vsc-row-selected-fg);",
        "}",
      ].join("\n"),
      addedLines: 6,
      removedLines: 0,
    },
    {
      path: "crates/laji-edit/src/legacy_strategy.rs",
      original: [
        "pub fn legacy_fallback() -> Option<Match> {",
        "    None",
        "}",
      ].join("\n"),
      modified: "",
      addedLines: 0,
      removedLines: 3,
    },
    {
      path: "crates/laji-edit/src/scratch_notes.md",
      original: "# notes\n",
      modified: "",
      addedLines: 0,
      removedLines: 1,
      missing: true,
    },
  ],
};

// The pager and the category column only exist at real-market scale, so pad the
// fixture with plausible DSH rows (24 per page → 63 rows = 3 pages).
{
  const market = RESULTS["plugins:market"];
  const cats = [
    ["tools", "命令行脚手架、文件批处理与批量重命名。"],
    ["memory", "长期记忆检索与上下文注入。"],
    ["search", "网页与代码库语义检索。"],
    ["dev", "开发流程自动化与提交规范检查。"],
    ["notify", "消息推送、定时提醒与告警路由。"],
  ];
  for (let i = 1; i <= 60; i += 1) {
    const [category, description] = cats[i % cats.length];
    market.plugins.push({
      // Mirrors the real DSH shape after normalisation: the display name is the
      // package name with @scope stripped, the id keeps the full form.
      id: `@dsh-fixture/dsh-fixture-${i}`,
      name: `dsh-fixture-${i}`,
      description,
      category,
      version: `0.${i}.0`,
      kind: ["bundle"],
      trust: "L0",
      featured: false,
      publisher: "dsh-fixture",
      keywords: ["命令行", category],
      stars: 1000 + i * 37,
      permissions: [],
      catalog: "remote",
      source: "DSH 插件市场",
      dir: "",
      downloads: 0,
      homepage: `https://github.com/dsh-fixture/dsh-fixture-${i}`,
      installable: true,
    });
  }

  // Two rows that exercise the pre-flight verdicts: a theme plugin that converts
  // into a Laji skin (install stays available) and a runtime plugin that has
  // nothing Laji can run (no install button, grey chip explains why).
  market.plugins.push(
    {
      id: "hub.dsh-angelina-themes",
      name: "deepseek-harness-angelina-themes",
      description: "Angelina 浅色与深色玻璃主题，带视差效果。转换后作为 Laji 皮肤包安装。",
      category: "skin",
      version: "0.1.0",
      kind: ["bundle"],
      trust: "L0",
      featured: false,
      publisher: "bilbillm",
      keywords: ["主题", "glass"],
      stars: 7,
      permissions: [],
      catalog: "remote",
      source: "DSH 插件市场",
      dir: "",
      downloads: 0,
      homepage: "https://github.com/bilbillm/deepseek-harness-angelina-themes",
      installable: true,
    },
    {
      id: "hub.dsh-angelina-runtime",
      name: "dsh-angelina-runtime",
      description: "Angelina 配色的运行时扩展（DSH 宿主注入，无 SKILL.md 也无主题 token）。",
      category: "notify",
      version: "1.0.3",
      kind: ["bundle"],
      trust: "L0",
      featured: false,
      publisher: "zhang-tod",
      keywords: ["通知"],
      stars: 12,
      permissions: [],
      catalog: "remote",
      source: "DSH 插件市场",
      dir: "",
      downloads: 0,
      homepage: "https://github.com/bilbillm/dsh-angelina-runtime",
      installable: true,
      unavailableKind: "dsh-runtime",
      unavailableReason: "DSH 运行时插件",
    },
  );
}

const nerve = {
  // settings:set must echo the payload back (like the real main does) — a null
  // reply makes the renderer normalize `null` into DEFAULT_SETTINGS, silently
  // reverting view-pref toggles (e.g. the activity-bar hide) right after the click.
  invoke: (method, payload) =>
    Promise.resolve(
      method === "settings:set"
        ? payload?.settings ?? null
        : method === "plugins:install"
          ? // Mirrors a successful install (external rows are converted server-side).
            { id: payload?.id ?? "", enabled: true, needsRestart: false, skin: null }
          : method === "plugins:probe"
            ? // Pre-flight: rows the fixture marked as runtime plugins stay refused.
              {
                results: (payload?.ids ?? []).map((id) =>
                  String(id).includes("runtime")
                    ? { id, ok: false, kind: "dsh-runtime", reason: "runtime plugin" }
                    : { id, ok: true, skills: 1 },
                ),
              }
            : method === "plugins:webExtensions"
              ? // Real converted packs, injected as JSON so the webext capture can
                // point at a pack on disk without a running plugin registry.
                (process.env.NERVE_UI_WEBEXT ? JSON.parse(process.env.NERVE_UI_WEBEXT) : [])
              : (RESULTS[method] ?? null),
    ),
  onDesktopEvent: (handler) => {
    // `review` scenario: push the run-review payload the session would send after
    // 「审查变更」 so the Changes panel can be captured without a daemon.
    if (scenario === "review") {
      setTimeout(() => handler(REVIEW_EVENT), 200);
    }
    if (scenario === "changes") {
      // Single-file diff doc: the shape `openDiff` produces when a run's changed
      // file is clicked, so the changes panel's diff pane can be captured.
      const original = [
        "use crate::{Match, Query};",
        "",
        "/// Score a candidate against the query, lower is better.",
        "pub fn score(query: &Query, candidate: &str) -> u32 {",
        "    let mut total = 0;",
        "    for term in &query.terms {",
        "        total += term.cost(candidate);",
        "    }",
        "    total",
        "}",
        "",
        "pub fn best<'a>(query: &Query, items: &'a [String]) -> Option<&'a String> {",
        "    items.iter().min_by_key(|s| score(query, s))",
        "}",
      ].join("\n");
      const modified = [
        "use crate::{Match, Query};",
        "",
        "/// Score a candidate against the query, lower is better.",
        "pub fn score(query: &Query, candidate: &str) -> u32 {",
        "    let mut total = 0;",
        "    for term in &query.terms {",
        "        total = total.saturating_add(term.cost(candidate));",
        "    }",
        "    total",
        "}",
        "",
        "pub fn best<'a>(query: &Query, items: &'a [String]) -> Option<&'a String> {",
        "    items.iter().min_by_key(|s| score(query, s))",
        "}",
        "",
        "#[cfg(test)]",
        "mod tests {",
        "    use super::*;",
        "",
        "    #[test]",
        "    fn empty_query_scores_zero() {",
        "        assert_eq!(score(&Query::default(), \"anything\"), 0);",
        "    }",
        "}",
      ].join("\n");
      setTimeout(
        () =>
          handler({
            type: "openDiff",
            path: "crates/laji-edit/src/fuzzy.rs",
            title: "crates/laji-edit/src/fuzzy.rs",
            original,
            modified,
          }),
        200,
      );
    }
    if (scenario === "image") {
      // Open an image document so the preview's zoom / pan can be driven for real.
      setTimeout(() => handler({ type: "openFile", path: "assets/logo.png" }), 200);
    }
    return () => undefined;
  },
  postSession: () => undefined,
  onSessionEvent: (handler) => {
    setTimeout(() => {
      for (const msg of sessionMessages()) handler(msg);
    }, 40);
    return () => undefined;
  },
  platform: process.platform,
};

function sessionMessages() {
  const init = {
    type: "init",
    config: {
      workspaceName: WORKSPACE.name,
      workspaceRoot: WORKSPACE.path,
      models: [
        { id: "", label: "daemon default", provider: "", modelId: "", baseUrl: "" },
        { id: "anthropic/claude-sonnet-4-5", label: "anthropic/claude-sonnet-4-5", provider: "anthropic", modelId: "claude-sonnet-4-5", baseUrl: "" },
        { id: "openai_compatible/gpt-4o-mini", label: "openai_compatible/gpt-4o-mini", provider: "openai_compatible", modelId: "gpt-4o-mini", baseUrl: "" },
      ],
      defaultMode: "ask",
      defaultModelId: "anthropic/claude-sonnet-4-5",
    },
    connection: { status: "connected", version: "0.1.0", socketPath: "unix:/run/user/1000/laji/daemon.sock", detail: null },
    conversation: { runs: [] },
    parentRunId: null,
    mode: "ask",
    modelId: "anthropic/claude-sonnet-4-5",
    editor: { path: "crates/laji-edit/src/fuzzy.rs", languageId: "rust", selection: { startLine: 12, endLine: 24, text: "" } },
  };
  if (scenario === "home") return [init];

  // 「四类待办全在场」：一次把审批 / 提问 / 计划 / 模式切换都塞进通道。
  // 纯 fixture —— 不连 daemon、不走模型，只为了看坞里主卡与排队行怎么分配。
  // 两个 run 共 5 张：run1 四类齐全，run2 再多一单审批。
  if (scenario === "attention") {
    const first = { ...RUNS[0], status: "awaiting" };
    const second = {
      ...RUNS[0],
      runId: "5c1f0f7a-11a1-4e39-9f5a-9c2f6a1b0004",
      prompt: "把 daemon 的事件流不变量补成文档并跑一遍 lint",
      title: "把 daemon 的事件流不变量补成文档并跑一遍 lint",
      createdAtMs: Date.now() - 12_000,
      mode: "auto",
    };
    const metaOf = (run) => ({
      runId: run.runId,
      prompt: run.prompt,
      parentRunId: null,
      mode: run.mode,
      modelId: run.modelId,
      explicitPaths: ["crates/laji-edit/src/fuzzy.rs"],
      openFilesCount: 1,
      selection: { path: "crates/laji-edit/src/fuzzy.rs", startLine: 12, endLine: 24 },
      createdAtMs: run.createdAtMs,
      replay: false,
    });
    const at = (runId, baseMs) => (seq, event) => ({
      type: "runEvent",
      runId,
      event: { seq, timestampMs: baseMs + seq * 1000, ...event },
    });
    const a = at(first.runId, Date.now() - 42_000);
    const b = at(second.runId, Date.now() - 12_000);
    const patchArgs = JSON.stringify({
      path: "crates/laji-edit/src/fuzzy.rs",
      hunks: [{ old: "x", new: "y" }],
    });
    return [
      init,
      { type: "runCreated", run: metaOf(first) },
      a(1, { kind: "status", status: "executing" }),
      a(2, { kind: "reasoning", text: "四件待办都在场：先读文件，再决定改哪儿。" }),
      a(3, { kind: "delta", text: "我把这次改动拆成四步，其中两处要你拍板。\n\n" }),
      a(4, {
        kind: "toolStarted",
        callId: "call-read",
        toolName: "builtin:read_file",
        argumentsJson: JSON.stringify({ path: "crates/laji-edit/src/fuzzy.rs" }),
      }),
      a(5, { kind: "toolFinished", callId: "call-read", ok: true, output: "1..120 of 240 lines", outputBytes: 4096, durationMs: 38 }),
      a(6, { kind: "toolStarted", callId: "call-patch", toolName: "builtin:apply_patch", argumentsJson: patchArgs }),
      a(7, {
        kind: "approval",
        callId: "call-patch",
        toolName: "builtin:apply_patch",
        argumentsJson: patchArgs,
        reason: "写类工具在 ask 模式需要审批（policy: mode=ask）",
        preview: [
          "--- a/crates/laji-edit/src/fuzzy.rs",
          "+++ b/crates/laji-edit/src/fuzzy.rs",
          "@@ -14,6 +14,12 @@",
          "     if let Some(trimmed) = unique_ignoring_trailing_ws(haystack, needle) {",
          "         return Some(Match::fuzzy(trimmed, Strategy::TrailingWhitespace));",
          "     }",
          "+    if let Some(reindented) = unique_ignoring_indent(haystack, needle) {",
          "+        return Some(Match::fuzzy(reindented, Strategy::Indent));",
          "+    }",
        ].join("\n"),
      }),
      a(8, {
        kind: "questionsProposed",
        callId: "call-ask",
        prompt: "第一件：打算玩几天？",
        options: [
          { id: "1d", label: "1 天：只看主景区（当天上下山）" },
          { id: "2d", label: "2 天 1 晚：经典路线，山顶住一晚看日出" },
          { id: "3d", label: "3 天 2 晚：主景区 + 宏村/西递古村" },
          { id: "4d", label: "4 天以上：加温泉 / 呈坎休闲" },
        ],
        allowCustom: true,
        customOptionId: "other",
        steps: [
          {
            prompt: "第一件：打算玩几天？",
            options: [
              { id: "1d", label: "1 天：只看主景区（当天上下山）" },
              { id: "2d", label: "2 天 1 晚：经典路线，山顶住一晚看日出" },
              { id: "3d", label: "3 天 2 晚：主景区 + 宏村/西递古村" },
              { id: "4d", label: "4 天以上：加温泉 / 呈坎休闲" },
            ],
            allowCustom: true,
            customOptionId: "other",
          },
        ],
      }),
      a(9, {
        kind: "planProposed",
        callId: "call-plan",
        planMarkdown: "# 黄山 3 天 2 晚\n\n1. D1 下午到汤口，住山下\n2. D2 云谷索道上山，光明顶看日落\n3. D3 迎客松下山，转宏村",
      }),
      a(10, {
        kind: "modeSwitchRequested",
        callId: "call-mode",
        targetMode: "auto",
        reason: "接下来 4 次工具调用都是只读检索，逐次审批没有意义。",
      }),
      a(11, { kind: "status", status: "awaiting" }),
      { type: "runCreated", run: metaOf(second) },
      b(1, { kind: "status", status: "executing" }),
      b(2, { kind: "delta", text: "文档这边先跑一遍 lint。\n\n" }),
      b(3, {
        kind: "toolStarted",
        callId: "call-lint",
        toolName: "builtin:run_terminal",
        argumentsJson: JSON.stringify({ command: "npm run lint" }),
      }),
      b(4, {
        kind: "approval",
        callId: "call-lint",
        toolName: "builtin:run_terminal",
        argumentsJson: JSON.stringify({ command: "npm run lint" }),
        reason: "命令类工具在 auto 模式仍需确认",
        preview: "npm run lint",
      }),
      b(5, { kind: "status", status: "awaiting" }),
    ];
  }

  const runId = RUNS[0].runId;
  const meta = {
    runId,
    prompt: RUNS[0].prompt,
    parentRunId: null,
    mode: "ask",
    modelId: "anthropic/claude-sonnet-4-5",
    explicitPaths: ["crates/laji-edit/src/fuzzy.rs"],
    openFilesCount: 1,
    selection: { path: "crates/laji-edit/src/fuzzy.rs", startLine: 12, endLine: 24 },
    createdAtMs: Date.now() - 42_000,
    replay: false,
  };
  const ev = (seq, event) => ({ type: "runEvent", runId, event: { seq, timestampMs: Date.now() - (40 - seq) * 1000, ...event } });
  return [
    init,
    { type: "runCreated", run: meta },
    ev(1, { kind: "status", status: "executing" }),
    ev(2, { kind: "reasoning", text: "先确认 fuzzy.rs 里现有的三级回退，再决定新增策略的位置与测试点。" }),
    ev(3, {
      kind: "delta",
      text: "我先读了 `fuzzy.rs`，现有回退是 **精确 → 行尾空白 → 相似度**。\n\n计划：\n\n1. 在相似度之前插入「统一缩进差」策略\n2. 命中非精确策略时在工具结果里追加 `note`\n3. 为歧义命中补一条拒绝用例\n\n",
    }),
    ev(4, { kind: "toolStarted", callId: "call-1", toolName: "builtin:read_file", argumentsJson: JSON.stringify({ path: "crates/laji-edit/src/fuzzy.rs" }) }),
    ev(5, { kind: "toolFinished", callId: "call-1", ok: true, output: "1..120 of 240 lines", outputBytes: 4096, durationMs: 38 }),
    ev(6, { kind: "toolStarted", callId: "call-2", toolName: "builtin:apply_patch", argumentsJson: JSON.stringify({ path: "crates/laji-edit/src/fuzzy.rs", hunks: [{ old: "x", new: "y" }] }) }),
    ev(7, {
      kind: "approval",
      callId: "call-2",
      toolName: "builtin:apply_patch",
      argumentsJson: JSON.stringify({ path: "crates/laji-edit/src/fuzzy.rs", hunks: [{ old: "x", new: "y" }] }),
      reason: "写类工具在 ask 模式需要审批（policy: mode=ask）",
      preview: [
        "--- a/crates/laji-edit/src/fuzzy.rs",
        "+++ b/crates/laji-edit/src/fuzzy.rs",
        "@@ -14,6 +14,12 @@",
        "     if let Some(trimmed) = unique_ignoring_trailing_ws(haystack, needle) {",
        "         return Some(Match::fuzzy(trimmed, Strategy::TrailingWhitespace));",
        "     }",
        "+    if let Some(reindented) = unique_ignoring_indent(haystack, needle) {",
        "+        // 替换文本按目标缩进重排，避免把 4 空格补丁写进 tab 缩进的文件。",
        "+        return Some(Match::fuzzy(reindented, Strategy::Indent));",
        "+    }",
        "     unique_by_similarity(haystack, needle, SIMILARITY_THRESHOLD)",
        " }",
      ].join("\n"),
    }),
    ev(8, { kind: "status", status: "awaiting" }),
  ];
}

contextBridge.exposeInMainWorld("nerve", nerve);
