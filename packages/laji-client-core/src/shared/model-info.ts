// 模型菜单的产品信息位：一句话定位 / 消耗倍率 / 上下文窗口 / 限时活动 / 价格。
//
// 口径（改这里就是改全端展示，别在 UI 里散落硬编码）：
// - `desc` / `contextWindow`：厂商公开信息，用于「这模型是干什么的」。
// - `rate`：**产品消耗倍率**，基准 = DeepSeek（1.00x）。这是定价决策、不由价格表推导；
//   调整定价只改本表。费率口径变更时同一处改，不做二次换算。
// - `price`：USD / 1M token 的实际价格，来源 `crates/laji-model/prices.toml`（采集日期见该文件头）。
//   只在有真实价格的型号上给出 —— 缺价格时界面上不显示价格行，不编造。
// - `promo`：限时活动标签（kind 对应 i18n 文案），`window` 是活动时段说明。
// 未收录的模型返回 null → 菜单只显示名称，不显示任何数字。
//
// 匹配规则与价格表一致：先精确匹配，再取最长前缀（覆盖带日期后缀的型号，如 claude-sonnet-4-5-20250929）。

export type ModelPromoKind = "free" | "discount" | "night";

export interface ModelPromo {
  kind: ModelPromoKind;
  /** Activity window, e.g. weekday peak hours. Shown in the detail card when present. */
  window?: string;
}

export interface ModelInfo {
  desc: string;
  contextWindow?: string;
  /** Consumption multiplier relative to DeepSeek (1.00x). */
  rate?: string;
  prompt?: ModelPromo;
  price?: { input: number; output: number };
  /**
   * Reasoning capability, used as a fallback when the daemon catalog hasn't loaded
   * (`supportsReasoning` undefined) so the thinking-effort selector still works.
   */
  reasoning?: boolean;
}

/** Longest-prefix lookup, same contract as `crates/laji-model/prices.toml`. */
const TABLE: Record<string, ModelInfo> = {
  deepseek: {
    desc: "DeepSeek 旗舰对话模型，编码与推理均衡，工具调用稳定。",
    contextWindow: "128K",
    rate: "1.00",
    reasoning: true,
    price: { input: 0.27, output: 1.1 },
  },
  "deepseek-flash": {
    desc: "DeepSeek 旗舰对话模型，编码与推理均衡，工具调用稳定。",
    contextWindow: "128K",
    rate: "1.00",
    reasoning: true,
    price: { input: 0.27, output: 1.1 },
  },
  "kimi-k3": {
    desc: "长文本阅读与聚合检索擅长，超长上下文稳定性好。",
    contextWindow: "256K",
    rate: "0.00",
    reasoning: true,
    prompt: { kind: "free" },
  },
  "glm-5.3": {
    desc: "中文写作与结构化输出强，性价比高。",
    contextWindow: "200K",
    rate: "0.65",
    reasoning: true,
  },
  "grok-4.7": {
    desc: "实时信息与 agentic 检索表现好，适合联网任务。",
    contextWindow: "256K",
    rate: "0.79",
    reasoning: true,
  },
  claude: {
    desc: "复杂工程任务最强，长 agent 链稳定。",
    contextWindow: "200K",
    rate: "1.20",
    reasoning: true,
    price: { input: 3, output: 15 },
  },
  "claude-sonnet-4-5": {
    desc: "复杂工程任务最强，长 agent 链稳定。",
    contextWindow: "200K",
    rate: "1.20",
    reasoning: true,
    price: { input: 3, output: 15 },
  },
  "gpt-4.1": {
    desc: "1M 上下文窗口，指令遵循与代码生成均衡。",
    contextWindow: "1M",
    rate: "0.90",
    reasoning: false,
    price: { input: 2, output: 8 },
  },
};

function lookup(key: string): ModelInfo | null {
  const k = key.trim().toLowerCase();
  if (k === "") return null;
  let best: ModelInfo | null = null;
  let bestLen = -1;
  for (const [name, info] of Object.entries(TABLE)) {
    if (!k.startsWith(name)) continue;
    if (name.length > bestLen) {
      best = info;
      bestLen = name.length;
    }
  }
  return best;
}

/**
 * Resolve picker info from whatever identifiers a profile has. Model id wins (most specific),
 * then profile name, then preset id — so `profile:gpt-4.1` and a custom model pointing at
 * `gpt-4.1` both resolve.
 */
export function modelInfoFor(keys: {
  modelId?: string;
  profileName?: string;
  presetId?: string;
}): ModelInfo | null {
  for (const key of [keys.modelId, keys.profileName, keys.presetId]) {
    if (!key) continue;
    const hit = lookup(key);
    if (hit) return hit;
  }
  return null;
}
