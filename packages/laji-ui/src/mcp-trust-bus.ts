// MCP「信任」按钮的宿主回调总线。
//
// 时间线里的审批卡住在 @laji/ui（桌面端、编辑器、旧版共用），它拿不到应用侧的设置
// 写入能力，所以「点信任 → 落规则 → 放行当前这条」整条链交给应用层注册进来；没有注册
// 宿主的应用不渲染这颗按钮。挂在 window 单例上，和 `confirmBus` 同构，HMR 重新实例化
// 模块也不会把生产方与消费者拆开。
import { useSyncExternalStore } from "react";

export interface McpTrustPrompt {
  runId: string;
  callId: string;
}

/** 宿主：弹确认、写 `[permissions].allow`、放行当前这次调用。 */
export type McpTrustHandler = (server: string, prompt: McpTrustPrompt) => void;

interface Bus {
  handler: McpTrustHandler | null;
  listeners: Set<() => void>;
}

function bus(): Bus {
  const w = window as unknown as { __lajiMcpTrustBus?: Bus };
  w.__lajiMcpTrustBus ??= { handler: null, listeners: new Set() };
  return w.__lajiMcpTrustBus;
}

function emit(): void {
  for (const listener of bus().listeners) listener();
}

/** 注册宿主；返回注销函数（应用卸载时调用）。 */
export function registerMcpTrustHandler(handler: McpTrustHandler | null): () => void {
  bus().handler = handler;
  emit();
  return () => {
    if (bus().handler !== handler) return;
    bus().handler = null;
    emit();
  };
}

export function mcpTrustHandler(): McpTrustHandler | null {
  return bus().handler;
}

/** 未注册宿主时是空操作——按钮本来就不会渲染。 */
export function requestMcpTrust(server: string, prompt: McpTrustPrompt): void {
  bus().handler?.(server, prompt);
}

export function subscribeMcpTrust(listener: () => void): () => void {
  bus().listeners.add(listener);
  return () => {
    bus().listeners.delete(listener);
  };
}

/** 审批卡用它判断要不要渲染信任按钮。 */
export function useMcpTrustHandler(): McpTrustHandler | null {
  return useSyncExternalStore(subscribeMcpTrust, mcpTrustHandler, () => null);
}
