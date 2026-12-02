// 生成两件交付物：① 可内嵌的精选表 ② 离线可视化总览
import fs from 'node:fs';

const T = JSON.parse(fs.readFileSync('model-output-limits.json', 'utf8'));
const P = T.providers;
const asOf = T.meta.as_of.slice(0, 16).replace('T', ' ');

// ---------- ① 精选表：主流原厂 + 非日期快照 + 每家最多 20 条 ----------
const CURATED = ['openai', 'anthropic', 'gemini', 'xai', 'mistral', 'deepseek', 'dashscope',
  'qwen_ai_platform', 'moonshot', 'minimax', 'zai', 'cohere', 'ai21', 'amazon_nova',
  'meta_llama', 'groq', 'ollama'];
const isDated = (k) => /(-\d{4}-\d{2}-\d{2}|-\d{8})$/.test(k);
const curated = {};
for (const p of CURATED) {
  const m = P[p]; if (!m) continue;
  // 键可能是 "provider/model" 形式，先剥掉与 provider 同名的前缀，再去日期快照
  const norm = (k) => (k.startsWith(p + '/') ? k.slice(p.length + 1) : k);
  const picked = Object.keys(m)
    .map((k) => [k, norm(k)])
    .filter(([, id]) => id && !id.includes('/') && !isDated(id))
    .sort((a, b) => m[b[0]].out - m[a[0]].out)
    .slice(0, 20);
  if (picked.length) curated[p] = Object.fromEntries(picked.map(([k, id]) => [id, m[k]]));
}
fs.writeFileSync('model-output-limits.curated.json', JSON.stringify({
  meta: { ...T.meta, schema: 'providers[provider][model_id] = { in, out, reasoning?, suspect? }',
    note: '精选表：仅主流原厂、去日期快照。适合内嵌进代码；需要全量请用 model-output-limits.json。' },
  providers: curated,
}, null, 2));
const curatedCount = Object.values(curated).reduce((n, m) => n + Object.keys(m).length, 0);
console.log(`curated: ${Object.keys(curated).length} providers / ${curatedCount} models / ${(fs.statSync('model-output-limits.curated.json').size/1024).toFixed(1)} KB`);

// ---------- ② 每家最强输出（取每家 out 最大的模型）----------
const allOrigin = ['openai', 'anthropic', 'gemini', 'vertex_ai', 'xai', 'mistral', 'deepseek',
  'dashscope', 'moonshot', 'minimax', 'zai', 'cohere', 'ai21', 'amazon_nova', 'groq', 'ollama'];
const flagships = [];
for (const p of allOrigin) {
  const m = P[p]; if (!m) continue;
  const best = Object.entries(m).sort((a, b) => b[1].out - a[1].out)[0];
  if (best) flagships.push({ provider: p, id: best[0], ...best[1] });
}
flagships.sort((a, b) => b.out - a.out);

// ---------- ③ provider 覆盖排行 ----------
const coverage = Object.entries(P).map(([p, m]) => ({ p, n: Object.keys(m).length }))
  .sort((a, b) => b.n - a.n).slice(0, 14);

// ---------- ④ 可疑值清单 ----------
const suspects = [];
for (const [p, m] of Object.entries(P))
  for (const [k, r] of Object.entries(m)) if (r.suspect) suspects.push({ p, k, ...r });
suspects.sort((a, b) => b.out - a.out);

const fx = (n) => n >= 1000 ? n.toLocaleString('en-US') : String(n);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const maxOut = Math.max(...flagships.map((f) => f.out));
const barRow = (f) => {
  const pct = Math.max(1.5, (f.out / maxOut) * 100);
  const color = f.suspect ? '#A32D2D' : '#185FA5';
  const tint = f.suspect ? '#FCEBEB' : '#E6F1FB';
  return `<div class="row">
    <div class="lab" title="${esc(f.id)}">${esc(f.provider)}<span class="mid">${esc(f.id.split('/').pop())}</span></div>
    <div class="track"><div class="fill" style="width:${pct.toFixed(1)}%;background:${tint};border-right:2px solid ${color}"></div></div>
    <div class="val" style="color:${color}">${fx(f.out)}${f.suspect ? ' <span class="flag">可疑</span>' : ''}</div>
  </div>`;
};

const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>各模型单次最大输出内置表 · 总览</title>
<style>
:root{--bg:#f7f8fa;--card:#fff;--bd:#e3e5e8;--fg:#1f2328;--mut:#6b7280;--acc:#185FA5;--warn:#A32D2D}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.65 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:1000px;margin:0 auto;padding:32px 20px 56px}
h1{font-size:22px;font-weight:600;margin:0 0 6px}
.sub{color:var(--mut);font-size:13px;margin-bottom:24px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:28px}
.card{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:14px 16px}
.card .k{font-size:12px;color:var(--mut)}
.card .v{font-size:22px;font-weight:600;margin-top:2px}
section{background:var(--card);border:1px solid var(--bd);border-radius:12px;padding:20px 22px;margin-bottom:20px}
h2{font-size:15px;font-weight:600;margin:0 0 4px}
.hint{font-size:12px;color:var(--mut);margin-bottom:16px}
.row{display:grid;grid-template-columns:210px 1fr 96px;align-items:center;gap:12px;margin-bottom:9px}
.lab{font-size:12px;color:var(--fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mid{color:var(--mut);margin-left:6px}
.track{background:#f1f3f5;border-radius:4px;height:16px;overflow:hidden}
.fill{height:16px;border-radius:4px 0 0 4px}
.val{font-size:12px;text-align:right;font-variant-numeric:tabular-nums}
.flag{display:inline-block;background:#FCEBEB;color:#A32D2D;border-radius:3px;padding:0 4px;font-size:11px}
table{width:100%;border-collapse:collapse;font-size:12.5px}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid #eef0f2}
th{color:var(--mut);font-weight:500;background:#fafbfc}
td.n{text-align:right;font-variant-numeric:tabular-nums}
code{font-family:ui-monospace,Consolas,monospace;font-size:12px;background:#f1f3f5;padding:1px 5px;border-radius:3px}
ol{margin:0;padding-left:20px}ol li{margin-bottom:5px}
.foot{color:var(--mut);font-size:12px;text-align:center;margin-top:28px}
</style></head><body><div class="wrap">
<h1>各模型单次最大输出（max_output_tokens）内置表</h1>
<div class="sub">数据源 ${esc(T.meta.source)} · 抓取于 ${esc(asOf)} · 经 CDN 镜像获取</div>

<div class="cards">
<div class="card"><div class="k">Provider 数</div><div class="v">${T.meta.counts.providers}</div></div>
<div class="card"><div class="k">模型条目</div><div class="v">${fx(T.meta.counts.models)}</div></div>
<div class="card"><div class="k">精选表体积</div><div class="v">${(fs.statSync('model-output-limits.curated.json').size/1024).toFixed(1)} KB</div></div>
<div class="card"><div class="k">可疑值（需人工核）</div><div class="v" style="color:var(--warn)">${T.meta.counts.suspect}</div></div>
</div>

<section>
<h2>各家最强输出上限</h2>
<div class="hint">取每家 out 最大的模型。红色 = 上游数据可疑（out 与 in 相同且 &gt;65536），不可直接采信。</div>
${flagships.map(barRow).join('\n')}
</section>

<section>
<h2>Provider 覆盖排行</h2>
<div class="hint">表内收录的模型条目数，前 14 名。</div>
${coverage.map((c) => `<div class="row"><div class="lab">${esc(c.p)}</div><div class="track"><div class="fill" style="width:${(c.n/coverage[0].n*100).toFixed(1)}%;background:#E6F1FB;border-right:2px solid #185FA5"></div></div><div class="val">${c.n}</div></div>`).join('\n')}
</section>

<section>
<h2>查询回退链（命中率的关键）</h2>
<div class="hint">精确匹配必然漏，靠逐级回退兜住长尾模型名。</div>
<ol>
<li><b>本地覆盖层</b> OVERRIDES —— 修正上游滞后、中转站差异（优先级最高）</li>
<li><b>精确匹配</b> <code>provider/model</code> 前缀形式</li>
<li><b>跨 provider 精确扫描</b> —— 同名多命中时按「原厂 &gt; 中转/聚合商 &gt; 路径更短 &gt; out 更大」排序</li>
<li><b>小写归一化</b></li>
<li><b>逐级去后缀</b> —— 剥掉 <code>-20250929</code>、<code>-latest</code>、<code>-preview</code> 后重试</li>
<li><b>家族前缀</b> —— 最短扩展名优先</li>
<li><b>provider 默认值</b></li>
<li><b>全局兜底</b> 4096 —— 宁可少写，也不触发截断</li>
</ol>
</section>

<section>
<h2>可疑值清单（Top 12）</h2>
<div class="hint">上游把 <code>max_tokens</code> 同时塞给 in/out 导致的失真，共 ${T.meta.counts.suspect} 条。解析器会降级为低置信并退到 provider 保守默认。</div>
<table><thead><tr><th>Provider</th><th>模型</th><th class="n">in</th><th class="n">out</th></tr></thead><tbody>
${suspects.slice(0, 12).map((s) => `<tr><td>${esc(s.p)}</td><td>${esc(s.k)}</td><td class="n">${fx(s.in)}</td><td class="n" style="color:var(--warn)">${fx(s.out)}</td></tr>`).join('\n')}
</tbody></table>
</section>

<div class="foot">由 build-table.mjs → gen-artifacts.mjs 生成 · 建议每月刷新一次</div>
</div></body></html>`;

fs.writeFileSync('index.html', html);
console.log(`report: index.html  ${(fs.statSync('index.html').size/1024).toFixed(1)} KB  flagships=${flagships.length}`);
