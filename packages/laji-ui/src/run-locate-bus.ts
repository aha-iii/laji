// 「回会话里看这一轮」的宿主回调总线。
//
// 产物面板在右栏，时间线在会话页，中间还隔着皮肤（内置 ChatView、studio、terminal…）。真正知道
// 该怎么跳的只有 `useConversationScroll.jumpToRun` —— 它落位之前先解除「贴底跟随」，否则下一批
// 输出就把读者拽回底部，跳了等于没跳。所以把跳转能力注册进来，面板只发请求，不自己摸 DOM。
// 挂在 window 单例上，和 `mcp-trust-bus` 同构，HMR 重新实例化模块也不会把生产方与消费者拆开。
export type RunLocateHandler = (runId: string) => boolean;

interface Bus {
  handler: RunLocateHandler | null;
}

function bus(): Bus {
  const w = window as unknown as { __lajiRunLocateBus?: Bus };
  w.__lajiRunLocateBus ??= { handler: null };
  return w.__lajiRunLocateBus;
}

/** 注册跳转能力；返回注销函数。 */
export function registerRunLocateHandler(handler: RunLocateHandler | null): () => void {
  bus().handler = handler;
  return () => {
    if (bus().handler !== handler) return;
    bus().handler = null;
  };
}

/**
 * 请求在会话里定位某一轮。当前皮肤没有注册（它不负责时间线）时返回 false —— 调用方还会把
 * 产物面板切到那一轮，所以这里没必要兜底滚动。
 */
export function requestRunLocate(runId: string): boolean {
  return bus().handler?.(runId) ?? false;
}
