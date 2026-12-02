/**
 * 把外部插件的加载失败原文翻成用户能读的一句话。
 *
 * 外部插件从市场装进来，拿到的 ctx 是空的（Laji 只实现渲染层那一半契约），
 * 所以最常见的失败形态是「第一句就摸一个没有的宿主服务」：
 * `ctx.effect is not a function`。原始 TypeError 写进卡片没人看得懂，也没法
 * 判断该怪谁 —— 这里把服务名换成人话，并点明是 Laji 缺服务，而不是插件损坏。
 *
 * 纯字符串处理，不碰 DOM，单独成模块是为了能直接用 Node 测。
 */

/** DSH（cordis）服务名 → 它在本插件里的用途。 */
export const HOST_SERVICES: Record<string, string> = {
  effect: "插件生命周期",
  locale: "多语言文案",
  slots: "设置页插槽",
  settingsScope: "设置存储",
  settings: "设置服务",
  remote: "DSH 后端接口",
  tools: "工具运行时",
  credentials: "凭据库",
  webServer: "内置 Web 服务",
};

function describe(service: string): string {
  const label = HOST_SERVICES[service];
  return label === undefined
    ? `它要 DSH 宿主的 ${service} 服务，Laji 没有`
    : `它要 DSH 宿主的「${label}」(${service})，Laji 没有这项服务`;
}

export function explainLoadError(raw: string): string {
  const missingCall = /\bctx\.(\w+) is not a function/.exec(raw);
  const called = missingCall?.[1];
  if (called !== undefined) return describe(called);
  const missingRead = /Cannot read properties of undefined \(reading '(\w+)'\)/.exec(raw);
  const read = missingRead?.[1];
  if (read !== undefined && HOST_SERVICES[read] !== undefined) return describe(read);
  return raw;
}
