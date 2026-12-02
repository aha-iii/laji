import { useEffect, useState } from "react";

import { useT } from "../i18n";
import { Icon } from "./Icon";

/** 本会话内启用「完全权限」沙箱或「完全访问」策略后不再重复弹窗。 */
export const FULL_PERMISSION_CONFIRM_KEY = "laji.runPolicy.fullAccessConfirmed";

export function isFullPermissionConfirmed(): boolean {
  try {
    return typeof sessionStorage !== "undefined" && sessionStorage.getItem(FULL_PERMISSION_CONFIRM_KEY) === "1";
  } catch {
    return false;
  }
}

export function markFullPermissionConfirmed(): void {
  try {
    sessionStorage.setItem(FULL_PERMISSION_CONFIRM_KEY, "1");
  } catch {
    /* ignore */
  }
}

interface Props {
  open: boolean;
  titleId: string;
  onClose(): void;
  onConfirm(): void;
}

export function FullPermissionConfirmModal({ open, titleId, onClose, onConfirm }: Props) {
  const t = useT();
  const [riskOk, setRiskOk] = useState(false);

  useEffect(() => {
    if (open) setRiskOk(false);
  }, [open]);

  if (!open) return null;

  const confirm = () => {
    if (!riskOk) return;
    markFullPermissionConfirmed();
    onConfirm();
  };

  return (
    <div className="run-policy-full-modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="run-policy-full-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="run-policy-full-modal-close"
          aria-label={t("runPolicy.fullModal.cancel")}
          onClick={onClose}
        >
          <Icon name="x" size={14} />
        </button>
        <div className="run-policy-full-modal-head">
          <span className="run-policy-full-modal-badge" aria-hidden="true">
            <Icon name="warning" size={18} />
          </span>
          <h2 id={titleId}>{t("runPolicy.fullModal.title")}</h2>
        </div>
        <ul className="run-policy-full-modal-risks">
          {[t("runPolicy.fullModal.risk1"), t("runPolicy.fullModal.risk2"), t("runPolicy.fullModal.risk3")].map(
            (risk) => (
              <li key={risk}>
                <span className="run-policy-full-modal-dot" aria-hidden="true" />
                {risk}
              </li>
            ),
          )}
        </ul>
        <label className={riskOk ? "run-policy-full-check is-on" : "run-policy-full-check"}>
          <input type="checkbox" checked={riskOk} onChange={(e) => setRiskOk(e.target.checked)} />
          <span className="run-policy-full-check-box" aria-hidden="true">
            <Icon name="check" size={10} />
          </span>
          <span>{t("runPolicy.fullModal.confirm")}</span>
        </label>
        <div className="run-policy-full-actions">
          <button type="button" className="ant-btn" onClick={onClose}>
            {t("runPolicy.fullModal.cancel")}
          </button>
          <button type="button" className="ant-btn run-policy-full-btn-primary" disabled={!riskOk} onClick={confirm}>
            {t("runPolicy.fullModal.continue")}
          </button>
        </div>
      </div>
    </div>
  );
}
