// 发送前门控：一条消息离开渲染器之前，先问主进程「这个模型 id daemon 解析得出来吗」。
//
// 只有 `catalogKnown && !resolvable` 才弹框。判定（含 profile 名归一化）只发生在主进程
// （`models:sendGuard`），渲染器只消费结论——两条发送入口（App.tsx 与 useAgentSession.ts）
// 因此禁止各自拼 modelId，一律走本 hook。

import { useCallback, useMemo, useRef, useState } from "react";

import type { SendOptions } from "@laji/client-core/shared/messages";
import type { SendModelVerdict } from "@laji/client-core/shared/models";
import type { UiMode } from "@laji/client-core/shared/model";
import type { UiSandboxScope } from "@laji/client-core/shared/run-policy";

import { invoke, post } from "../bridge";

export interface SendGatePayload {
  text: string;
  mode: UiMode;
  modelId: string;
  options: SendOptions;
  meta: { sessionRootRunId?: string; forceNewSession?: boolean; sandboxScope?: UiSandboxScope };
}

export interface SendGateState extends SendGatePayload {
  /** 归一化后的 profile 名（只进弹框副文案，不参与判定）。 */
  missing: string;
  /** 主进程给的可解析候选（含 auto）。 */
  candidates: SendModelVerdict["candidates"];
}

export type SendGateChoice =
  /** 换一个可用模型（含 auto）发这次。 */
  | { kind: "model"; modelId: string }
  /** 去设置 → Models 自己配；本次不发。 */
  | { kind: "settings" }
  /** 取消 / Esc：本次不发。 */
  | { kind: "cancel" };

/** 发一帧 `send`；可选项按存在与否展开，避免把 `undefined` 写进帧。 */
function postSend(payload: SendGatePayload, modelId: string, modelOnce: boolean): void {
  post({
    type: "send",
    text: payload.text,
    mode: payload.mode,
    modelId,
    options: payload.options,
    ...(payload.meta.sessionRootRunId !== undefined ? { sessionRootRunId: payload.meta.sessionRootRunId } : {}),
    ...(payload.meta.sandboxScope !== undefined ? { sandboxScope: payload.meta.sandboxScope } : {}),
    ...(payload.meta.forceNewSession !== undefined ? { forceNewSession: payload.meta.forceNewSession } : {}),
    ...(modelOnce ? { modelOnce: true } : {}),
  });
}

/**
 * `send()`：门控 + 发送。被拦下时返回一个 pending Promise，用户做完选择后 resolve
 * `true`（已发出）/ `false`（未发出）。返回 `false` 时 Composer 会保留文本与附件。
 */
export function useSendGate(): {
  send(payload: SendGatePayload): Promise<boolean>;
  gate: SendGateState | null;
  decide(choice: SendGateChoice): void;
} {
  const [gate, setGate] = useState<SendGateState | null>(null);
  // 同一时刻只允许一个 gate：未决的 resolve 与它的 payload 一起放 ref，state 只负责渲染
  //（异步 resolve 不该被 React 的批处理拖住）。
  const pendingRef = useRef<{ payload: SendGatePayload; resolve(sent: boolean): void } | null>(null);

  const send = useCallback(async (payload: SendGatePayload): Promise<boolean> => {
    // 弹框还开着时又来一次发送（队列 flush / 第二处入口）：本次不发，文本仍在输入框。
    if (pendingRef.current !== null) return false;
    let verdict: SendModelVerdict;
    try {
      verdict = await invoke("models:sendGuard", { modelId: payload.modelId });
    } catch {
      // 门控自身失败不该拦发送（daemon 未连接时同理）：交给主进程的最后防线。
      verdict = { catalogKnown: false, resolvable: true, missing: null, candidates: [] };
    }
    if (!verdict.catalogKnown || verdict.resolvable) {
      postSend(payload, payload.modelId, false);
      return true;
    }
    return await new Promise<boolean>((resolve) => {
      pendingRef.current = { payload, resolve };
      setGate({ ...payload, missing: verdict.missing ?? "", candidates: verdict.candidates });
    });
  }, []);

  const decide = useCallback((choice: SendGateChoice): void => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    setGate(null);
    if (pending === null) return;
    if (choice.kind === "model") {
      postSend(pending.payload, choice.modelId, true);
      pending.resolve(true);
      return;
    }
    // 「去设置」与「取消」都不发送：文本与附件留在输入框，用户改完设置可以原样再发。
    pending.resolve(false);
  }, []);

  return useMemo(() => ({ send, gate, decide }), [send, gate, decide]);
}
