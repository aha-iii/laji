// confirmBus 的唯一消费者：把 `confirmDialog(...)` 渲染成应用内深色确认框。

import { useSyncExternalStore } from "react";

import { ConfirmDialog } from "./ConfirmDialog";
import { confirmSnapshot, settleConfirm, subscribeConfirm } from "./confirmBus";

export function GlobalConfirmDialog() {
  const request = useSyncExternalStore(subscribeConfirm, confirmSnapshot, confirmSnapshot);
  if (request === null) return null;
  return (
    <ConfirmDialog
      key={request.id}
      title={request.title}
      message={request.message}
      confirmLabel={request.confirmLabel}
      cancelLabel={request.cancelLabel}
      danger={request.danger}
      onConfirm={() => settleConfirm(true)}
      onClose={() => settleConfirm(false)}
    />
  );
}
