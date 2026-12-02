// 「时间线现在停在哪一轮」的广播总线。
//
// 会话页知道自己滚到了哪一轮（ChatTurnNav 的 activeRunId），产物面板在右栏、隔着皮肤
// （内置、studio、终端……）。两栏说的是同一件事：读者眼前这一轮。各自记一个「当前」必然
// 对不上，所以让会话页广播、面板订阅。挂 window 单例，和 `run-locate-bus` 同构，
// HMR 重新实例化模块也不会把生产方与消费者拆开。

type Listener = (runId: string | null) => void;

interface Bus {
  listeners: Set<Listener>;
  current: string | null;
}

function bus(): Bus {
  // `globalThis` 而非 `window`：渲染端与单测同一份实现，单测不需要 jsdom。
  const g = globalThis as unknown as { __lajiActiveTurnBus?: Bus };
  g.__lajiActiveTurnBus ??= { listeners: new Set(), current: null };
  return g.__lajiActiveTurnBus;
}

/** 会话页上报「读者眼前这一轮」。同值重复上报不惊动订阅方。 */
export function publishActiveTurn(runId: string | null): void {
  const b = bus();
  if (b.current === runId) return;
  b.current = runId;
  for (const listener of b.listeners) listener(runId);
}

/** 订阅轮次变化，订阅时会先收到当前值；返回注销函数。 */
export function subscribeActiveTurn(listener: Listener): () => void {
  const b = bus();
  b.listeners.add(listener);
  listener(b.current);
  return () => {
    b.listeners.delete(listener);
  };
}
