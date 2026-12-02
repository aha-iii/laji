// Auto 路由的模型清单：唯一维护点。
//
// 这几档 profile 每次启动都会写进 config.toml（`settings.models` 里没有它们），也不以单行
// 出现在 Composer 与设置页 —— 菜单上只露出 `Auto` 一项，它路由到这里的模型。
//
// 每一档都必须有内置 Key（`pack/internal-test/local-api-keys.json` 里的
// `NERVE_MODEL_<PROFILE_ID>` 槽）；缺 Key 的档位会让 Auto 路由到一个跑不起来的 profile。
//
// 顺序有意义：第一条就是 Auto 实际指向的模型。加一档 / 换模型只改 AUTO_MODEL_SPECS。
//
// profile id 固定用 `auto-` 前缀（如 `auto-deepseek-v4-1-flash`），**不**复用
// `newUserModelFromPreset` 派生的 `opencode-<model>` 裸 slug：那是「某厂商第 1 个账号」
// 的命名空间，用户自己添加 OpenCode 账号配同一个模型时会得到同 id，两条 profile 在
// config.toml 里重名（daemon 直接拒绝启动），或用户副本被 withAutoModels 静默丢弃。
// auto 自己独占一个命名空间后，两者永远不同 id，可共存。

import { newUserModelFromPreset, type UserModelEntry } from "./user-models";

interface AutoModelSpec {
  /** `shared/providers.ts` 里的厂商 preset id（决定协议、端点与鉴权方式）。 */
  presetId: string;
  /** 该厂商的模型 id。 */
  modelId: string;
  /**
   * profile id：固定在 `auto-` 命名空间，与用户自己添加的 `opencode-<model>` 条目分开。
   * 由 `auto-` + 模型 slug 组成，daemon 只接受 `[A-Za-z0-9_-]+`。
   */
  id: string;
  /**
   * 端点必须随 profile 钉死写入 config.toml。
   *
   * `opencode` 这个 preset 在厂商清单里是 OpenCode Zen、endpoint 为空（清单不给固定
   * 端点）；若只靠 preset 取 `baseUrl`，managed block 里就缺 `base_url`，daemon 会把
   * 请求回退到 OpenAI 官方地址 `api.openai.com` —— 带着 opencode 的 Key 必挂。
   */
  baseUrl: string;
}

/** OpenCode Go 网关端点（内置 Key 只在这个网关上有效）。 */
const OPENCODE_GO_BASE_URL = "https://opencode.ai/zen/go/v1";

/** Auto 可用的档位；第一项即 Auto 的默认指向。每档都要有内置 Key（`pack/internal-test/local-api-keys.json`）。 */
const AUTO_MODEL_SPECS: readonly AutoModelSpec[] = [
  { presetId: "opencode", modelId: "deepseek-v4.1-flash", id: "auto-deepseek-v4-1-flash", baseUrl: OPENCODE_GO_BASE_URL },
  { presetId: "opencode", modelId: "glm-5.3-flash", id: "auto-glm-5-3-flash", baseUrl: OPENCODE_GO_BASE_URL },
];

export const AUTO_MODELS: readonly UserModelEntry[] = AUTO_MODEL_SPECS.map((s) => ({
  ...newUserModelFromPreset(s.presetId, s.modelId),
  id: s.id,
  baseUrl: s.baseUrl,
}));

export const AUTO_MODEL_IDS: ReadonlySet<string> = new Set(AUTO_MODELS.map((m) => m.id));

/** Auto 路由指向的 profile 名（清单第一条）。 */
export function autoRoutingProfile(): string {
  return AUTO_MODELS[0]!.id;
}

/**
 * Auto 档位排在最前，再接用户自己的条目。
 *
 * 与 Auto 同 id 的用户条目直接丢弃：Auto 必须指向我们发布并控制的那一档，
 * 不能指向用户改过的副本。
 */
export function withAutoModels(models: readonly UserModelEntry[]): UserModelEntry[] {
  return [...AUTO_MODELS, ...models.filter((m) => !AUTO_MODEL_IDS.has(m.id))];
}

/** Composer / 设置页要隐藏的 profile 名：Auto 自己那几档。 */
export function autoHiddenProfileNames(): ReadonlySet<string> {
  return new Set(AUTO_MODEL_IDS);
}
