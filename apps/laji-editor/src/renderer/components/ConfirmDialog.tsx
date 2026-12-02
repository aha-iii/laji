// In-app confirm dialog (replaces native window.confirm in the desktop shell).

import { useEffect, useRef } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";

export interface ConfirmDialogProps {
  title: string;
  /** Optional body copy; omit for title-only confirms (e.g. delete task). */
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Primary action uses danger styling (delete, uninstall, …). */
  danger?: boolean;
  busy?: boolean;
  onConfirm(): void;
  onClose(): void;
}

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
  const t = useT();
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
    <div className="nd-overlay nd-overlay-center nd-confirm-overlay" onMouseDown={busy ? undefined : onClose}>
      <div
        className="nd-dialog nd-confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="nd-confirm-title"
        aria-describedby={message ? "nd-confirm-message" : undefined}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="nd-confirm-inner">
          <div className="nd-confirm-head">
            <h2 id="nd-confirm-title">{title}</h2>
            <button type="button" className="nd-confirm-close" disabled={busy} aria-label={cancel} onClick={onClose}>
              <Icon name="x" size={14} />
            </button>
          </div>
          {message ? (
            <p id="nd-confirm-message" className="nd-confirm-body">
              {message}
            </p>
          ) : null}
          <div className="nd-confirm-actions">
            <button type="button" className="nd-confirm-btn nd-confirm-btn-cancel" disabled={busy} onClick={onClose}>
              {cancel}
            </button>
            <button
              ref={confirmRef}
              type="button"
              className={`nd-confirm-btn ${danger ? "nd-confirm-btn-danger" : "nd-confirm-btn-primary"}`}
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
