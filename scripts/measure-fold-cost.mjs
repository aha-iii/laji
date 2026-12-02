// 折叠（compaction）成本复测：折叠频率 + 每次摘要调用的真实缓存单价。
//
// 数据源两个：
//   1. `{data_dir}/state.db` → `usage`（每次请求的 input / cache_read）
//   2. `{data_dir}/model-interactions/*.jsonl`（摘要调用 = 请求里带 COMPACTION_DIRECTIVE 的那条 user 消息）
//
// 用法：node scripts/measure-fold-cost.mjs [--data <dir>] [--sessions N] [--gate <tokens>]
//
// 两个判据：
//   - 折叠频率：越闸轮次 vs 摘要调用次数。比值远小于 1 说明限制来自**折叠窗口几何**
//     （`stale_read::plan::plan` 的 `cut ≥ task_user+3`），不是阈值。
//   - 单次成本：摘要调用的 input − cache_read（未命中 token）。基准见设计 notes §13.5。

import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { DatabaseSync } from "node:sqlite";

const DIRECTIVE = "Summarize the conversation transcript above";
const MAX_LOG_BYTES = 80 * 1024 * 1024;

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function dataDirs() {
  const explicit = arg("data") ?? process.env.LAJI_DATA_DIR;
  if (explicit) return [explicit];
  const local = process.env.LOCALAPPDATA ?? path.join(process.env.HOME ?? "", ".local", "share");
  return [path.join(local, "laji"), path.join(local, "laji-dev")];
}

const gate = Number.parseInt(arg("gate") ?? String(Math.ceil(128_000 * 0.6)), 10);
const sessionsToScan = Number.parseInt(arg("sessions") ?? "6", 10);
const dirs = dataDirs();

const usageByRun = new Map();
let usageRows = 0;
for (const d of dirs) {
  const db = path.join(d, "state.db");
  if (!fs.existsSync(db)) continue;
  const h = new DatabaseSync(db, { readOnly: true });
  for (const r of h.prepare("SELECT run_id, ts_ms, input_tokens, cache_read_tokens FROM usage").all()) {
    if (!usageByRun.has(r.run_id)) usageByRun.set(r.run_id, []);
    usageByRun.get(r.run_id).push(r);
    usageRows += 1;
  }
  h.close();
}
console.log(`usage 行数=${usageRows}  闸门=${gate} tokens（0.6 × 有效窗口的兜底值）`);

const files = [];
for (const d of dirs) {
  const dir = path.join(d, "model-interactions");
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    const st = fs.statSync(p);
    if (st.size <= MAX_LOG_BYTES) files.push({ p, mtime: st.mtimeMs });
  }
}
files.sort((a, b) => b.mtime - a.mtime);

const summaryCalls = [];
const perSession = [];
for (const f of files.slice(0, sessionsToScan)) {
  const rl = readline.createInterface({ input: fs.createReadStream(f.p), crlfDelay: Infinity });
  let requests = 0;
  const runs = new Set();
  for await (const line of rl) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    requests += 1;
    runs.add(rec.run_id);
    const msgs = rec.request?.messages ?? [];
    if (!msgs.some((m) => typeof m.content === "string" && m.content.startsWith(DIRECTIVE))) continue;
    summaryCalls.push({ run: rec.run_id, ts: rec.ts_ms, session: path.basename(f.p, ".jsonl").slice(0, 8) });
  }
  perSession.push({ name: path.basename(f.p, ".jsonl").slice(0, 8), requests, runs: [...runs] });
}

console.log("\n折叠频率：");
console.log("session   requests  越闸轮次  摘要调用  最大input");
let allAbove = 0;
for (const s of perSession) {
  let above = 0;
  let max = 0;
  for (const run of s.runs) {
    for (const r of usageByRun.get(run) ?? []) {
      if (r.input_tokens > gate) above += 1;
      max = Math.max(max, r.input_tokens);
    }
  }
  const calls = summaryCalls.filter((c) => c.session === s.name).length;
  allAbove += above;
  console.log(
    `  ${s.name}  ${String(s.requests).padStart(8)}  ${String(above).padStart(8)}  ${String(calls).padStart(8)}  ${String(max).padStart(9)}`,
  );
}
console.log(
  `  合计：越闸 ${allAbove} 轮 / 摘要调用 ${summaryCalls.length} 次 = ${allAbove > 0 ? (summaryCalls.length / allAbove).toFixed(2) : "n/a"}` +
    `（远小于 1 → 限制来自窗口几何，不是阈值）`,
);

console.log("\n单次摘要调用的成本（对齐 provider usage）：");
let sumIn = 0;
let sumHit = 0;
let matched = 0;
for (const c of summaryCalls) {
  const rows = usageByRun.get(c.run) ?? [];
  let best = null;
  for (const r of rows) {
    const delta = Math.abs((r.ts_ms ?? 0) - (c.ts ?? 0));
    if (best === null || delta < best.delta) best = { r, delta };
  }
  if (!best || best.delta > 120_000) continue;
  matched += 1;
  sumIn += best.r.input_tokens;
  sumHit += best.r.cache_read_tokens;
}
if (matched > 0) {
  console.log(
    `  对齐 ${matched}/${summaryCalls.length} 次：input=${sumIn}  cache_read=${sumHit}  命中=${((sumHit / sumIn) * 100).toFixed(1)}%  平均未命中/次=${Math.round((sumIn - sumHit) / matched)}`,
  );
}
