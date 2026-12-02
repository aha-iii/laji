// 从 LiteLLM 原始表抽取「各模型单次最大输出」精简表
// 用法: node build-table.mjs [raw.json] [out.json]
import fs from 'node:fs';
import path from 'node:path';

const RAW = process.argv[2] || 'litellm_raw.json';
const OUT = process.argv[3] || 'model-output-limits.json';

const raw = JSON.parse(fs.readFileSync(RAW, 'utf8'));
const providers = {};
let models = 0, aliases = 0, suspects = 0;

const num = (v) => (Number.isFinite(v) ? v : null);

for (const [id, v] of Object.entries(raw)) {
  if (id === 'sample_spec' || !v || v.mode !== 'chat') continue;
  const out = num(v.max_output_tokens);
  if (out === null) continue;
  const p = v.litellm_provider || 'unknown';
  const inTok = num(v.max_input_tokens) ?? num(v.max_tokens);
  const rec = {
    in: inTok,
    out,
    ...(v.supports_reasoning === true ? { reasoning: true } : {}),
    // 上游脏数据：out 被直接抄成 in（max_tokens 兜底），上下文一大就明显失真
    ...(inTok !== null && out === inTok && out > 65536 ? { suspect: 1 } : {}),
  };
  if (rec.suspect) suspects++;
  (providers[p] ??= {})[id] = rec;
  models++;

  // 把 aliases 展开成同 provider 下的等价条目（LiteLLM 加载期才展开，落盘时补上）
  for (const a of (v.aliases || [])) {
    if (typeof a === 'string' && a && !(a in providers[p])) { providers[p][a] = rec; aliases++; }
  }
}

// provider 名排序，内部按 out 降序再按 id 升序，保证 diff 稳定
const sorted = {};
for (const p of Object.keys(providers).sort()) {
  const entries = Object.entries(providers[p]).sort(
    (a, b) => (b[1].out - a[1].out) || a[0].localeCompare(b[0])
  );
  sorted[p] = Object.fromEntries(entries);
}

const table = {
  meta: {
    source: 'BerriAI/litellm :: model_prices_and_context_window.json',
    source_url: 'https://cdn.jsdelivr.net/gh/BerriAI/litellm@main/model_prices_and_context_window.json',
    schema: 'providers[provider][model_id] = { in, out, reasoning? }',
    as_of: new Date().toISOString(),
    counts: { providers: Object.keys(sorted).length, models: models + aliases, canonical: models, aliases, suspect: suspects },
    note: 'out = 该 provider 声明的单次最大输出 token；suspect=1 表示上游 out 与 in 相同且 >65536，视为可疑值，切勿直接作为上限使用。走代理/中转时实际可用上限可能更低。',
  },
  providers: sorted,
};

fs.writeFileSync(OUT, JSON.stringify(table, null, 2));
const kb = (fs.statSync(OUT).size / 1024).toFixed(0);
console.log(`wrote ${OUT}  ${kb} KB`);
console.log(`providers=${table.meta.counts.providers} models=${table.meta.counts.models} (canonical=${models}, aliases=${aliases}) suspect=${suspects}`);
console.log('top providers:', Object.entries(sorted).slice(0, 8).map(([p, m]) => `${p}:${Object.keys(m).length}`).join(' '));
