import { useEffect, useRef } from "react";

import { useI18n } from "../i18n";
import { Icon } from "./Icon";

export interface ConfirmDialogProps {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm(): void;
  onClose(): void;
}

/** In-app confirm dialog (replaces native window.confirm in Electron / VS Code webview). */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  danger = false,
  busy = false,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const { t } = useI18n();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancel = cancelLabel ?? t("common.cancel");
  const confirm = confirmLabel ?? t("common.confirm");

  useEffect(() => {
    confirmRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  return (
    <div
      className="na-confirm-overlay"
      role="presentation"
      onMouseDown={busy ? undefined : onClose}
    >
      <div
        className="na-confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="na-confirm-title"
        aria-describedby={message ? "na-confirm-message" : undefined}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="na-confirm-inner">
          <div className="na-confirm-head">
            <h2 id="na-confirm-title">{title}</h2>
            <button
              type="button"
              className="na-confirm-close"
              disabled={busy}
              aria-label={cancel}
              onClick={onClose}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
          {message ? (
            <p id="na-confirm-message" className="na-confirm-body">
              {message}
            </p>
          ) : null}
          <div className="na-confirm-actions">
            <button
              type="button"
              className="na-confirm-btn na-confirm-btn-cancel"
              disabled={busy}
              onClick={onClose}
            >
              {cancel}
            </button>
            <button
              ref={confirmRef}
              type="button"
              className={`na-confirm-btn ${danger ? "na-confirm-btn-danger" : "na-confirm-btn-primary"}`}
              disabled={busy}
              onClick={onConfirm}
            >
              {confirm}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
