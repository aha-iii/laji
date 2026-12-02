// 全应用共用的一次性确认弹框总线。
//
// 原生 `window.confirm` 在深色皮肤下弹出的是系统白框（标题只有应用名），与本应用的
// 视觉完全脱节；这里把它换成可 await 的 `confirmDialog(...)`，样式统一走 ConfirmDialog。
// 与 runReviewDialogBus 同构：状态挂在 window 单例上，HMR 重新实例化模块也不会把
// 生产方与消费者拆开。

export interface ConfirmOptions {
  title: string;
  /** 可选正文；只有标题时改留空。 */
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** 主按钮用危险色（删除、卸载、覆盖…）。 */
  danger?: boolean;
}

export interface ConfirmRequest extends ConfirmOptions {
  /** 每次请求自增，供宿主当 key 重置内部焦点。 */
  id: number;
}

interface ConfirmBus {
  request: ConfirmRequest | null;
  listeners: Set<() => void>;
  seq: number;
  resolve: ((ok: boolean) => void) | null;
}

function bus(): ConfirmBus {
  const w = window as unknown as { __ndConfirmBus?: ConfirmBus };
  w.__ndConfirmBus ??= { request: null, listeners: new Set(), seq: 0, resolve: null };
  return w.__ndConfirmBus;
}

function emit(): void {
  for (const listener of bus().listeners) listener();
}

/** 打开确认弹框；用户确认得到 `true`，取消/关闭/Esc 得到 `false`。 */
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  const b = bus();
  // 上一个还挂着就按取消收尾，避免调用方永远等不到结果。
  b.resolve?.(false);
  return new Promise<boolean>((resolve) => {
    b.seq += 1;
    b.resolve = resolve;
    b.request = { ...options, id: b.seq };
    emit();
  });
}

/** 宿主在用户点击后调用；重复调用是空操作。 */
export function settleConfirm(ok: boolean): void {
  const b = bus();
  if (b.request === null) return;
  const resolve = b.resolve;
  b.request = null;
  b.resolve = null;
  emit();
  resolve?.(ok);
}

export function subscribeConfirm(listener: () => void): () => void {
  const b = bus();
  b.listeners.add(listener);
  return () => {
    b.listeners.delete(listener);
  };
}

export function confirmSnapshot(): ConfirmRequest | null {
  return bus().request;
}
