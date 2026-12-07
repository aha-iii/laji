// 厂商品牌色与首字母徽标：「添加服务商」弹窗的厂商网格和设置页的「已添加」列表共用一份，
// 同一个厂商在两处不会出现两种颜色。表里没有的厂商用 id 派生的稳定色 + 厂商名首字母。

const BRAND_STYLE: Readonly<Record<string, { bg: string; glyph: string }>> = {
  deepseek: { bg: "#4d6bfe", glyph: "D" },
  openai: { bg: "#10a37f", glyph: "O" },
  anthropic: { bg: "#d97757", glyph: "A" },
  google: { bg: "#4285f4", glyph: "G" },
  gemini: { bg: "#4285f4", glyph: "G" },
  groq: { bg: "#f55036", glyph: "G" },
  qwen: { bg: "#615ced", glyph: "Q" },
  opencode: { bg: "#2f6fed", glyph: "OC" },
  "opencode-go": { bg: "#2f6fed", glyph: "GO" },
  ollama: { bg: "#4b5563", glyph: "OL" },
  mistral: { bg: "#fa520f", glyph: "M" },
  xai: { bg: "#111827", glyph: "X" },
  moonshotai: { bg: "#1f2937", glyph: "K" },
  "moonshotai-cn": { bg: "#1f2937", glyph: "K" },
  zai: { bg: "#0f766e", glyph: "Z" },
  minimax: { bg: "#f97316", glyph: "MM" },
  cerebras: { bg: "#f59e0b", glyph: "C" },
  nvidia: { bg: "#76b900", glyph: "N" },
  together: { bg: "#0ea5e9", glyph: "T" },
  fireworks: { bg: "#ef4444", glyph: "F" },
  huggingface: { bg: "#fbbf24", glyph: "HF" },
  openrouter: { bg: "#6366f1", glyph: "OR" },
  "vercel-ai-gateway": { bg: "#111827", glyph: "V" },
  "amazon-bedrock": { bg: "#ff9900", glyph: "B" },
  azure: { bg: "#0078d4", glyph: "AZ" },
  "github-copilot": { bg: "#24292f", glyph: "GH" },
  "google-vertex": { bg: "#4285f4", glyph: "GV" },
  meta: { bg: "#0866ff", glyph: "M" },
  "openai-codex": { bg: "#10a37f", glyph: "CX" },
  baseten: { bg: "#111827", glyph: "BA" },
  radius: { bg: "#7c3aed", glyph: "R" },
  xiaomi: { bg: "#ff6900", glyph: "MI" },
  "kimi-coding": { bg: "#1f2937", glyph: "K" },
  "ant-ling": { bg: "#0ea5e9", glyph: "AL" },
  custom: { bg: "#8b8f96", glyph: "?" },
};

const FALLBACK_BG = ["#0f766e", "#b45309", "#7c3aed", "#0369a1", "#be123c", "#4d7c0f"] as const;

/** `label` 是厂商原名（品牌名，不翻译），只用来取回落首字母。 */
export function providerBrand(presetId: string, label = ""): { bg: string; glyph: string } {
  const known = BRAND_STYLE[presetId];
  if (known) return known;
  let hash = 0;
  for (const ch of presetId) hash = (hash * 31 + ch.charCodeAt(0)) % 997;
  const initial = label.trim().charAt(0).toUpperCase();
  return { bg: FALLBACK_BG[hash % FALLBACK_BG.length]!, glyph: initial === "" ? "?" : initial };
}
