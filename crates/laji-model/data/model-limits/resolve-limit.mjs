// 内置表查询器：精确 -> 归一 -> 去后缀 -> 家族前缀 -> provider 默认 -> 全局兜底
// 用法: node resolve-limit.mjs gpt-5.2 claude-sonnet-4-5 gemini-2.5-pro ollama/llama3.3
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const TABLE = JSON.parse(fs.readFileSync(path.join(here, 'model-output-limits.json'), 'utf8'));

// ---- 可维护的本地覆盖层（优先级最高，用于修正上游滞后/中转站差异）----
const OVERRIDES = {
  // 'my-gateway/some-model': { in: 128000, out: 8192 },
};

// ---- provider 默认值（表里查不到该 provider 任何模型时使用）----
const PROVIDER_DEFAULTS = {
  openai: 16384, anthropic: 8192, gemini: 8192, vertex_ai: 8192,
  azure: 16384, bedrock: 8192, mistral: 8192, xai: 8192,
  openrouter: 8192, deepseek: 8192, groq: 8192, ollama: 4096,
};

// ---- 全局兜底：**保守**，宁可少写也不触发 400/截断 ----
const GLOBAL_FALLBACK = { in: null, out: 4096, reasoning: undefined, matched_by: 'global-fallback', confidence: 'low' };

// ---- 原厂优先级：同名模型在多 provider 出现时，原厂值 > 中转/聚合商值 ----
// 顺序即优先级；不在表内的一律视为中转/聚合商，排到最后
const ORIGIN_PROVIDERS = [
  'openai', 'anthropic', 'gemini', 'xai', 'mistral', 'deepseek', 'dashscope',
  'qwen_ai_platform', 'moonshot', 'zai', 'minimax', 'cohere', 'ai21',
  'vertex_ai-language-models', 'vertex_ai', 'amazon_nova', 'meta_llama',
  'groq', 'cerebras', 'together_ai', 'ollama',
];

// LiteLLM 的模型键有两种形态：裸 id（"gpt-5"）与自带前缀 id（"gemini/gemini-2.5-pro"）。
// 统一成规范化 id，避免拼出 "gemini/gemini/gemini-2.5-pro" 这类重复前缀。
const canon = (p, k) => (k.includes('/') ? k : `${p}/${k}`);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$|^\d{8}$/;
const QUALIFIER_RE = /^(latest|preview|beta|alpha|exp|experimental|instruct|chat|v\d+|\d{4})$/i;

function* suffixTrims(id) {
  const parts = id.split('-');
  for (let n = parts.length; n >= 1; n--) yield parts.slice(0, n).join('-');
}

function findByPrefix(id) {
  // 家族前缀：最短扩展名优先（避免撞上怪异的远期变体），同长度取 out 大者
  const cands = [];
  for (const [p, models] of Object.entries(TABLE.providers)) {
    for (const [mid, rec] of Object.entries(models)) {
      const bare = mid.includes('/') ? mid.split('/').pop() : mid;
      if (bare.startsWith(id)) cands.push([bare.length, rec, canon(p, mid), p]);
    }
  }
  if (!cands.length) return null;
  cands.sort((a, b) => a[0] - b[0] || b[1].out - a[1].out);
  const [, rec, cid, prov] = cands[0];
  return { ...rec, _hit: cid, _prov: prov };
}

export function resolveLimit(rawId, opts = {}) {
  const id = String(rawId || '').trim();
  if (!id) return { ...GLOBAL_FALLBACK, model: id };
  const lower = id.toLowerCase();
  const wantedProvider = opts.provider || (id.includes('/') ? id.split('/')[0] : null);
  const bare = id.includes('/') ? id.split('/').pop() : id;

  const pack = (rec, matched_by, confidence, hit, prov, candidates) => ({
    model: id, in: rec.in ?? null, out: rec.out, reasoning: rec.reasoning,
    provider: prov || wantedProvider || undefined,
    candidates,
    // 上游可疑值：保留原值但降级，调用方据此决定是否采信
    matched_by: rec.suspect && matched_by !== 'override' ? matched_by + '(suspect)' : matched_by,
    confidence: rec.suspect && matched_by !== 'override' ? 'low' : confidence,
    suspect: rec.suspect === 1 || undefined,
    resolved_from: hit || id,
  });

  // 1. 本地覆盖
  if (OVERRIDES[id]) return pack(OVERRIDES[id], 'override', 'high', id, wantedProvider);
  if (OVERRIDES[bare]) return pack(OVERRIDES[bare], 'override', 'high', bare, wantedProvider);

  // 2. 精确（带 provider 前缀）
  if (wantedProvider && TABLE.providers[wantedProvider]?.[bare]) {
    return pack(TABLE.providers[wantedProvider][bare], 'exact', 'high', canon(wantedProvider, bare), wantedProvider);
  }
  // 3. 精确（裸 id，跨 provider 扫描；键本身可能是 "provider/model" 形式）
  const hits = [];
  for (const [p, models] of Object.entries(TABLE.providers)) {
    if (models[bare]) { hits.push([p, bare, models[bare]]); continue; }
    const k = Object.keys(models).find((m) => m.split('/').pop() === bare);
    if (k) hits.push([p, k, models[k]]);
  }
  if (hits.length) {
    // 原厂优先 → 路径层级更短（无中转前缀）→ out 更大
    const rank = ([p, k]) => {
      const oi = ORIGIN_PROVIDERS.indexOf(p);
      return (oi >= 0 ? oi : 500) * 10 + k.split('/').length;
    };
    hits.sort((a, b) => rank(a) - rank(b) || b[2].out - a[2].out);
    const preferred = hits[0];
    return pack(preferred[2], hits.length === 1 ? 'exact' : 'exact-ambiguous', 'high',
      canon(preferred[0], preferred[1]), preferred[0], hits.length);
  }
  // 4. 归一化（小写）
  for (const [p, models] of Object.entries(TABLE.providers)) {
    const k = Object.keys(models).find((m) => m.toLowerCase() === lower);
    if (k) return pack(models[k], 'normalized', 'medium', canon(p, k), p);
  }
  // 5. 逐级去后缀（日期 / -latest / -preview ...）
  for (const cand of suffixTrims(bare)) {
    if (cand === bare) continue;
    for (const [p, models] of Object.entries(TABLE.providers)) {
      if (models[cand]) return pack(models[cand], 'suffix-trim', 'medium', canon(p, cand), p);
      const ci = Object.keys(models).find((m) => m.toLowerCase() === cand.toLowerCase());
      if (ci) return pack(models[ci], 'suffix-trim', 'medium', canon(p, ci), p);
    }
  }
  // 6. 家族前缀
  const fam = findByPrefix(bare) || findByPrefix(bare.replace(/-\d+.*$/, ''));
  if (fam) return pack(fam, 'family-prefix', 'low', fam._hit, fam._prov);
  // 7. provider 默认
  if (wantedProvider && PROVIDER_DEFAULTS[wantedProvider]) {
    return pack({ out: PROVIDER_DEFAULTS[wantedProvider] }, 'provider-default', 'low', wantedProvider, wantedProvider);
  }
  // 8. 全局兜底
  return { ...GLOBAL_FALLBACK, model: id };
}

// ---- 发送前建议：给工具调用/长文本输出留安全余量 ----
export function suggestSafeOutput(rawId, opts = {}) {
  const r = resolveLimit(rawId, opts);
  const headroom = opts.headroom ?? 0.8;          // 默认只用 80%，避开边界与计算误差
  let cap = opts.hardCap ?? 16384;                // 单次工具调用参数的经验上限
  // 可疑值（上游把 out 抄成 in）不可采信：退回 provider 保守默认
  if (r.suspect) cap = Math.min(cap, PROVIDER_DEFAULTS[r.provider] ?? 8192);
  const out = Math.max(512, Math.floor(Math.min(r.out * headroom, cap)));
  return { ...r, suggested_out: out, cap_applied: cap };
}

// ---- CLI ----
if (process.argv[1] && process.argv[1].endsWith('resolve-limit.mjs')) {
  const ids = process.argv.slice(2);
  const list = ids.length ? ids : [
    'gpt-5.2', 'gpt-4.1', 'o3',
    'claude-sonnet-4-5-20250929', 'claude-opus-4-5', 'claude-haiku-4-5',
    'gemini-2.5-pro', 'vertex_ai/gemini-3-pro-preview',
    'deepseek-chat', 'qwen-max', 'mistral-large-latest',
    'ollama/llama3.3', 'my-gateway/unknown-model-xyz',
  ];
  for (const id of list) {
    const r = suggestSafeOutput(id);
    console.log(
      id.padEnd(34),
      'out=' + String(r.out).padStart(7),
      'safe=' + String(r.suggested_out).padStart(6),
      'via=' + r.matched_by.padEnd(24),
      'from=' + (r.resolved_from || '-').padEnd(42),
      'p=' + (r.provider || '-')
    );
  }
}
