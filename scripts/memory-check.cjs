/*
 * 记忆巡检（只读）：一条命令输出全部判定。
 *
 *   node scripts/memory-check.cjs                     # 默认当前仓库工作区
 *   node scripts/memory-check.cjs "D:\\other\\ws"      # 换工作区看隔离
 *   node scripts/memory-check.cjs "D:\\other\\ws" <sessionRootRunId>   # 只看指定会话说
 *
 * 判定分两层：
 *   不变量（引擎必须始终成立，红了就是 bug）
 *     合成消息不得成为记忆 / user_said 置信度必须是 0.80 / supersede 链旧条目必须已撤销 /
 *     `.laji/memory.md` 行数必须等于生效条目数 / 召回注入的 id 必须仍生效
 *   现场（告诉你现在有什么，供人工对照提示词测试）
 *     各 source 计数、最近条目、待裁决队列、eagle episodes、全局记忆、最近 memory-ops、
 *     **终态四通路**（抽取 / 情景 / 摘要行 / 画像 逐条判定，回答「记了吗、记得对不对」）
 */
const { DatabaseSync } = require("node:sqlite");
const fs = require("fs");
const path = require("path");

const dataDir = path.join(process.env.LOCALAPPDATA, "laji");
const workspace = process.argv[2] || path.resolve(__dirname, "..");
const dbFile = path.join(dataDir, "memory", "mens0.db");
const mdFile = path.join(workspace, ".laji", "memory.md");
const globalMd = path.join(dataDir, "memory.md");

const fails = [];
const notes = [];
const iso = (ms) => new Date(Number(ms)).toISOString().replace("T", " ").slice(0, 19);
const fail = (id, msg) => fails.push(`${id}: ${msg}`);
/** 引擎在「本轮有 remember」时应当一条都不抽：用它判「让位」是否发生。 */
const wantedZero = (extracted, written) => Number(extracted) === 0 && Number(written) === 0;

console.log(`工作区   : ${workspace}`);
console.log(`语义库   : ${dbFile}${fs.existsSync(dbFile) ? "" : "  （不存在 → 可能是 legacy 后端）"}`);
if (!fs.existsSync(dbFile)) {
  console.log("\n没有 mens0 库：本机用的是 legacy 后端，抽取器在 crates/laji-memory（口径与 mens0 相同），");
  console.log("用 `laji memory list` / `status` 看内容即可。");
  process.exit(0);
}

const db = new DatabaseSync(dbFile, { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000");
const all = (sql, ...args) => db.prepare(sql).all(...args);

// ---------------------------------------------------------------- 不变量
const SYNTHETIC = ["[Conversation summary]", "[Context]", "[Task state]"];
const active = all(
  "SELECT id, content, source, confidence, created_at_ms, supersedes FROM semantic_entries WHERE workspace_id = ? AND revoked = 0",
  workspace,
);

for (const e of active) {
  const head = String(e.content).trimStart();
  if (SYNTHETIC.some((p) => head.startsWith(p))) {
    fail("A 合成消息入记忆", `[${e.id.slice(0, 8)}] ${e.source} ${JSON.stringify(String(e.content).slice(0, 60))}`);
  }
  if (e.source === "user_said" && Math.abs(e.confidence - 0.8) > 0.001) {
    fail("B user_said 置信度", `[${e.id.slice(0, 8)}] conf=${e.confidence}（应为 0.80）`);
  }
  if (e.supersedes) {
    const old = db.prepare("SELECT revoked FROM semantic_entries WHERE id = ?").get(e.supersedes);
    if (!old) fail("C supersede 链", `[${e.id.slice(0, 8)}] supersedes ${e.supersedes} 但旧条目不存在`);
    else if (old.revoked === 0) fail("C supersede 链", `[${e.id.slice(0, 8)}] 旧条目 ${e.supersedes.slice(0, 8)} 未被撤销`);
  }
}

// 导出视图与 store 一致（export_markdown 只写 list_active，行数必须相等）
if (fs.existsSync(mdFile)) {
  const mdLines = fs.readFileSync(mdFile, "utf8").split("\n").filter((l) => l.trim() !== "");
  if (mdLines.length !== active.length) {
    fail("D 导出视图不同步", `.laji/memory.md ${mdLines.length} 行 vs 生效条目 ${active.length} 条（下次 run 会自我修复）`);
  }
}

// 召回注入的 id 必须仍生效
const opsDir = path.join(dataDir, "memory-ops");
const events = [];
for (const f of fs.existsSync(opsDir) ? fs.readdirSync(opsDir) : []) {
  if (!f.endsWith(".jsonl")) continue;
  const full = path.join(opsDir, f);
  const st = fs.statSync(full);
  if (st.size === 0 || st.size > 40 * 1024 * 1024) continue;
  for (const line of fs.readFileSync(full, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      events.push({ ts: Number(r.ts_ms) || 0, kind: r.kind, file: f, detail: r.detail ?? {} });
    } catch {
      /* 残缺行忽略 */
    }
  }
}
for (const e of events.filter((x) => x.kind === "recall")) {
  for (const id of e.detail.semantic_ids ?? []) {
    const row = db.prepare("SELECT revoked FROM semantic_entries WHERE id = ?").get(id);
    if (!row) fail("E 注入已消失的条目", `recall 注入了 ${String(id).slice(0, 8)}，但该条目不存在`);
    else if (row.revoked !== 0) fail("E 注入已撤销的条目", `recall 注入了 ${String(id).slice(0, 8)}（revoked）`);
  }
}

// ---------------------------------------------------------------- 现场
console.log("\n=== 各 source 计数（生效中）===");
for (const r of all(
  "SELECT source, COUNT(*) AS n FROM semantic_entries WHERE workspace_id = ? AND revoked = 0 GROUP BY source ORDER BY n DESC",
  workspace,
)) {
  console.log(`  ${String(r.source).padEnd(16)} ${r.n}`);
}

console.log("\n=== user_said 明细（哨兵：应是「命中触发词的那一行」）===");
const said = all(
  "SELECT id, content, created_at_ms FROM semantic_entries WHERE workspace_id = ? AND source = 'user_said' AND revoked = 0 ORDER BY created_at_ms DESC LIMIT 20",
  workspace,
);
if (!said.length) console.log("  （无：合成消息没被误记，也没有纯偏好型事实）");
for (const r of said) console.log(`  ${iso(r.created_at_ms)} ${JSON.stringify(String(r.content).slice(0, 100))}`);

console.log("\n=== 最近 8 条生效条目 ===");
for (const r of all(
  "SELECT source, content, created_at_ms FROM semantic_entries WHERE workspace_id = ? AND revoked = 0 ORDER BY created_at_ms DESC LIMIT 8",
  workspace,
)) {
  console.log(`  ${iso(r.created_at_ms)} ${String(r.source).padEnd(14)} ${JSON.stringify(String(r.content).slice(0, 84))}`);
}

console.log("\n=== 待裁决队列（空 = 引擎自己都能定）===");
const defers = all(
  "SELECT id, candidate_content, conflicts_with_id, reason, created_at_ms FROM belief_defer_queue WHERE workspace_id = ? AND resolved = 0 ORDER BY created_at_ms",
  workspace,
);
if (!defers.length) console.log("  （空）");
for (const d of defers) {
  const other = d.conflicts_with_id
    ? db.prepare("SELECT content, revoked FROM semantic_entries WHERE id = ?").get(d.conflicts_with_id)
    : null;
  if (d.conflicts_with_id && !other) notes.push(`待裁决 ${d.id.slice(0, 8)} 的冲突条目已不存在（该条目被别处撤销过）`);
  console.log(`  [${d.id.slice(0, 8)}] ${iso(d.created_at_ms)} 理由: ${d.reason}`);
  console.log(`      候选: ${String(d.candidate_content).slice(0, 92)}`);
  console.log(`      冲突: ${other ? `${other.revoked ? "(已撤销) " : ""}${String(other.content).slice(0, 92)}` : "(无)"}`);
}

const ep = db.prepare("SELECT COUNT(*) AS n FROM episodes WHERE workspace_id = ? AND revoked = 0").get(workspace);
console.log(`\n=== 情景记忆 episodes ===\n  生效 ${ep.n} 条`);

console.log("\n=== 全局记忆 data_dir/memory.md ===");
console.log(
  fs.existsSync(globalMd)
    ? `  ${fs.readFileSync(globalMd, "utf8").split("\n").filter((l) => l.trim()).length} 行`
    : "  （不存在 → 没写过全局记忆）",
);

console.log("\n=== 最近 20 条 memory-ops（recall / retain / extract / defer_resolve / commit_session）===");
events.sort((a, b) => b.ts - a.ts);
if (!events.length) console.log("  （无）");
for (const e of events.slice(0, 20)) {
  const d = e.detail;
  const bits = [
    d.source ? `src=${d.source}` : "",
    d.outcome ? `outcome=${typeof d.outcome === "string" ? d.outcome : "dup"}` : "",
    typeof d.facts_written === "number" ? `written=${d.facts_written}/${d.facts_extracted}` : "",
    typeof d.semantic_count === "number" ? `recall=${d.semantic_count}` : "",
    d.resolution ? `resolution=${d.resolution}` : "",
    d.title ? `episode=${JSON.stringify(String(d.title).slice(0, 40))}` : "",
    d.content_preview ? JSON.stringify(String(d.content_preview).slice(0, 64)) : "",
    d.query_preview ? `q=${JSON.stringify(String(d.query_preview).slice(0, 44))}` : "",
  ].filter(Boolean);
  console.log(`  ${iso(e.ts)} ${String(e.kind).padEnd(16)} ${bits.join("  ")}`);
}

// ---------------------------------------------------------------- 终态四通路
console.log("\n=== 终态四通路（最近一个 session 逐条判定）===" );
const NOISE = ["(stopped:", "wall clock budget", "budget reached", "empty response"];
const byFile = new Map();
for (const e of events) {
  if (!byFile.has(e.file)) byFile.set(e.file, []);
  byFile.get(e.file).push(e);
}
// 只挑**真会话**：`_orphan.jsonl` 是文件导入/同步的合成桶（没有 Run、没有终态），
// 拿它当样本会把「没跑过终态」误报成「✗ 没写」。
const wantRoot = (process.argv[3] ?? "").trim();
const realSessions = [...byFile.entries()]
  .filter(([file, evs]) => file !== "_orphan.jsonl" && evs.some((e) => e.kind === "extract" || e.kind === "commit_session"))
  .map(([file, evs]) => ({ file, evs, ts: Math.max(...evs.map((e) => e.ts)) }))
  .sort((a, b) => b.ts - a.ts);
const sel = wantRoot ? (realSessions.find((s) => s.file.startsWith(wantRoot)) ?? null) : (realSessions[0] ?? null);
if (sel === null) {
  console.log(
    wantRoot
      ? `  （没有 ${wantRoot} 的 memory-ops 文件：确认这个 Run id 是本机的，且那一轮真的跑过；若它就是会话根，文件名应为 <root>.jsonl）`
      : "  （没有可判的 session：先跑一轮完整对话（有终态），再来）",
  );
} else {
  const root = sel.file.replace(/\.jsonl$/, "");
  console.log(`  session: ${root} · 最近事件 ${iso(sel.ts)}`);
  const pick = (kind) => sel.evs.filter((e) => e.kind === kind).sort((a, b) => b.ts - a.ts)[0];
  const retains = sel.evs.filter((e) => e.kind === "retain");

  // 1) 用户事实抽取（user_said）
  const ex = pick("extract");
  if (ex) {
    const d = ex.detail;
    const wrote = Number(d.facts_written ?? 0);
    const got = Number(d.facts_extracted ?? 0);
    const remembered = retains.length > 0;
    const verdict = remembered
      ? wantedZero(got, wrote)
        ? "✓ 本轮有 remember，抽取已让位（预期）"
        : `✗ 本轮有 remember 却仍抽出/写入了 ${got}/${wrote} 条（应当为 0）`
      : "· 本轮无 remember：抽取应正常执行，看下面 user_said 明细对不对";
    console.log(`  1) 抽取      written=${wrote}/${got} duplicates=${d.duplicates ?? 0} rejected=${d.rejected ?? 0}`);
    console.log(`     ${verdict}`);
    if (got === 0 && !remembered) notes.push("本轮无 remember 但抽到 0 条：多半是话里没有触发词（记住/务必/prefer/always use/以后都用…）");
  } else {
    console.log("  1) 抽取      （该 session 还没有 extract 记录）");
  }

  // 2) 情景 episode（每个 Root Run 终态一条）
  // ops 文件按「事件所属 Run」命名，跟随轮会落在子 Run 上，而 episode 挂的是**会话根**——
  // 不解析父链就会把「子轮没那条 episode」误报成 ✗。
  const epRoot = (() => {
    let id = root;
    try {
      const sdb = new (require("node:sqlite").DatabaseSync)(path.join(dataDir, "state.db"), { readOnly: true });
      for (let i = 0; i < 8; i += 1) {
        const row = sdb.prepare("SELECT parent_run_id FROM runs WHERE run_id = ?").get(id);
        const parent = row && row.parent_run_id ? String(row.parent_run_id) : "";
        if (!parent) break;
        id = parent;
      }
      sdb.close();
    } catch {
      /* state.db 打不开就用文件名本身 */
    }
    return id;
  })();
  if (epRoot !== root) console.log(`     （该 ops 文件属于子轮；会话根 = ${epRoot}）`);
  const ep = db
    .prepare(
      "SELECT title, narrative, outcome_excerpt, files_changed_json, created_at_ms FROM episodes WHERE workspace_id = ? AND session_root_run_id = ? AND revoked = 0 ORDER BY created_at_ms DESC LIMIT 1",
    )
    .get(workspace, epRoot);
  if (!ep) {
    console.log(`  2) 情景      ✗ 会话根 ${epRoot} 没有 episode（persist_session_summary 未跑，或那时不是 Root Run）`);
  } else {
    const narrated = /^status=\w+ turns=\d+ files=\d+$/.test(String(ep.narrative));
    const lines = [String(ep.outcome_excerpt ?? ""), String(ep.narrative ?? "")];
    const noise = lines.find((l) => NOISE.some((n) => l.toLowerCase().includes(n)));
    console.log(`  2) 情景      ${iso(ep.created_at_ms)} “${String(ep.title).slice(0, 42)}”`);
    console.log(`     narrative: ${String(ep.narrative).slice(0, 80)}`);
    console.log(`     outcome  : ${String(ep.outcome_excerpt ?? "(空)").slice(0, 96)}`);
    console.log(
      `     ${
        !narrated
          ? "✗ narrative 形状不对（应为 status=… turns=N files=M）"
          : noise
            ? `✗ 情景段带运行噪声：${JSON.stringify(noise.slice(0, 40))}`
            : "✓ 形状正确（只有状态/轮次/改动文件，不含会话正文）"
      }`,
    );
  }

  // 3) 语义库的会话摘要（旧旁路 auto_digest，默认关）
  const digestRows = all(
    "SELECT content, created_at_ms FROM semantic_entries WHERE workspace_id = ? AND source = 'session_digest' AND revoked = 0 ORDER BY created_at_ms DESC LIMIT 3",
    workspace,
  );
  console.log(`  3) 摘要行    生效 ${digestRows.length} 条（显示最多 3 条；旧旁路 auto_digest=true 才会新增）`);
  for (const r of digestRows) console.log(`     ${iso(r.created_at_ms)} ${JSON.stringify(String(r.content).slice(0, 78))}`);

  // 4) 用户画像（归纳作业，独立于上面）
  let induction = "未写（走默认）";
  try {
    const cfg = fs.readFileSync(path.join(dataDir, "config.toml"), "utf8");
    const m = cfg.match(/\[memory\]([\s\S]*?)(\n\[|$)/);
    if (m) {
      const on = /induction_enabled\s*=\s*true/.test(m[1]);
      induction = on ? "已开" : "已关";
    }
  } catch {
    /* 配置读不到就保持未知 */
  }
  const promoted = events.filter((e) => e.kind === "profile_promote").length;
  console.log(`  4) 画像      归纳开关 ${induction} · 历史 profile_promote 事件 ${promoted} 条`);
  console.log("     判据：开关关着 → 画像永远为空是预期；开着且攒够 min_sessions 后应当出现 profile_promote + 全局记忆变多");
}

// ---------------------------------------------------------------- daemon 是否已重建
console.log("\n=== daemon 二进制（面板「待裁决」卡需要新构建）===");
const proto = path.join(__dirname, "..", "proto", "laji", "agent", "v1", "daemon.proto");
const protoMs = fs.existsSync(proto) ? fs.statSync(proto).mtimeMs : 0;
for (const exe of [
  path.join(process.env.LOCALAPPDATA, "laji-dev", "apps", "laji-agent", "resources", "bin", "laji.exe"),
  path.join(dataDir, "..", "..", "laji-dev", "apps", "laji-agent", "resources", "bin", "laji.exe"),
]) {
  if (!fs.existsSync(exe)) continue;
  const ms = fs.statSync(exe).mtimeMs;
  console.log(`  ${exe}`);
  console.log(`    构建时间 ${iso(ms)} · proto 改动 ${iso(protoMs)} → ${ms > protoMs ? "✓ 含新 RPC" : "✗ 早于 proto 改动，需 build:win"}`);
}

// ---------------------------------------------------------------- 汇总
console.log("\n=== 判定 ===");
if (fails.length === 0) console.log("  ✓ 全部不变量成立");
for (const f of fails) console.log(`  ✗ ${f}`);
for (const n of notes) console.log(`  · ${n}`);
db.close();
process.exit(fails.length === 0 ? 0 : 1);
