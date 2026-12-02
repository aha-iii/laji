// 前缀缓存命中率复测（KV cache hit rate）。
//
// 数据源：`{data_dir}/state.db` → `usage`（`model-interactions` 日志**不含** usage）。
// 用法：node scripts/measure-prefix-cache.mjs [--data <dir>] [--runs N]
//
// 输出：总账命中率 + 每个 run 的命中率 + 低命中请求（< 50%）的明细。
// 「一次序列变更 = 恰好一次低命中」是设计基线（`docs/design/compaction/notes.md` §2.1），
// 所以复测时看的是：低命中的**次数**（折叠频率）而不是它们的存在。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function dataDir() {
  const explicit = arg("data") ?? process.env.LAJI_DATA_DIR;
  if (explicit) return explicit;
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), ".local", "share");
  const dev = path.join(local, "laji-dev", "state.db");
  return fs.existsSync(path.join(local, "laji", "state.db")) && !fs.existsSync(dev)
    ? path.join(local, "laji")
    : path.join(local, "laji-dev");
}

const dbPath = path.join(dataDir(), "state.db");
if (!fs.existsSync(dbPath)) {
  console.log(`no state.db at ${dbPath}`);
  process.exit(0);
}
const db = new DatabaseSync(dbPath, { readOnly: true });
const pct = (a, b) => (b > 0 ? ((a / b) * 100).toFixed(1) : "0.0");

console.log(`db: ${dbPath}`);
const rows = db
  .prepare(
    "SELECT run_id, ts_ms, input_tokens, cache_read_tokens, output_tokens, profile, model_id " +
      "FROM usage WHERE input_tokens > 0 ORDER BY ts_ms",
  )
  .all();
const total = rows.reduce(
  (a, r) => ({ input: a.input + r.input_tokens, hit: a.hit + r.cache_read_tokens }),
  { input: 0, hit: 0 },
);
console.log(`requests=${rows.length}  total input=${total.input}  cache_read=${total.hit}  hit=${pct(total.hit, total.input)}%`);

const byRun = new Map();
for (const r of rows) {
  const cur = byRun.get(r.run_id) ?? { n: 0, input: 0, hit: 0, first: r.ts_ms, last: r.ts_ms };
  cur.n += 1;
  cur.input += r.input_tokens;
  cur.hit += r.cache_read_tokens;
  cur.first = Math.min(cur.first, r.ts_ms);
  cur.last = Math.max(cur.last, r.ts_ms);
  byRun.set(r.run_id, cur);
}
const shown = Number.parseInt(arg("runs") ?? "12", 10);
console.log(`\n最近 ${shown} 个 run（按首次请求时间）：`);
const ordered = [...byRun.entries()].sort((a, b) => a[1].first - b[1].first).slice(-shown);
for (const [runId, s] of ordered) {
  const misses = rows.filter((r) => r.run_id === runId && r.cache_read_tokens * 2 < r.input_tokens).length;
  console.log(
    `  ${runId.slice(0, 8)}  n=${String(s.n).padStart(3)}  input=${String(s.input).padStart(9)}  hit=${pct(s.hit, s.input).padStart(5)}%  低命中=${misses}  ${new Date(s.first).toISOString().slice(0, 16)}`,
  );
}

const low = rows.filter((r) => r.cache_read_tokens * 2 < r.input_tokens);
console.log(`\n低命中请求（cache_read < 50% input）：${low.length} / ${rows.length}`);
for (const r of low.slice(-15)) {
  console.log(
    `  ${new Date(r.ts_ms).toISOString().slice(0, 19)}  ${r.run_id.slice(0, 8)}  input=${r.input_tokens}  hit=${pct(r.cache_read_tokens, r.input_tokens)}%`,
  );
}
db.close();
