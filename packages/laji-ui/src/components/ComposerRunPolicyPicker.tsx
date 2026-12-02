import { useCallback, useEffect, useId, useRef, useState } from "react";

import {
  RUN_POLICY_IDS,
  type UiRunPolicyId,
  isDefaultRunPolicy,
} from "@laji/client-core/shared/run-policy";
import { useT } from "../i18n";
import { Icon } from "./Icon";
import { FullPermissionConfirmModal, isFullPermissionConfirmed } from "./FullPermissionConfirmModal";

interface Props {
  value: UiRunPolicyId;
  onChange(id: UiRunPolicyId): void;
  disabled?: boolean;
  /** 定时任务等场景禁止「完全访问」。 */
  allowFullAccess?: boolean;
}

function dotClass(id: UiRunPolicyId): string {
  if (id === "readonly" || id === "plan") return "picker-mode-dot readonly";
  if (id === "full") return "picker-mode-dot full";
  if (id === "debug") return "picker-mode-dot debug";
  if (id === "auto") return "picker-mode-dot auto";
  return "picker-mode-dot standard";
}

export function ComposerRunPolicyPicker({
  value,
  onChange,
  disabled,
  allowFullAccess = true,
}: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [fullOpen, setFullOpen] = useState(false);
  const pendingFull = useRef<UiRunPolicyId | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const options = allowFullAccess ? RUN_POLICY_IDS : RUN_POLICY_IDS.filter((id) => id !== "full");

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  const tryPick = (id: UiRunPolicyId) => {
    if (id === "full" && !isFullPermissionConfirmed()) {
      pendingFull.current = id;
      setFullOpen(true);
      close();
      return;
    }
    onChange(id);
    close();
  };

  const confirmFull = () => {
    setFullOpen(false);
    onChange("full");
    pendingFull.current = null;
  };

  const policyName = t(`runPolicy.${value}.label`);
  const triggerLabel = t("runPolicy.pickerTrigger", { name: policyName });

  return (
    <>
      <div className={`composer-picker composer-run-policy-picker${open ? " open" : ""}`} ref={rootRef}>
        <button
          type="button"
          className="picker-trigger"
          aria-label={t("runPolicy.pickerAria")}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={listId}
          title={t(`runPolicy.${value}.hint`)}
          disabled={disabled}
          onClick={() => setOpen((v) => !v)}
        >
          <span className={dotClass(value)} aria-hidden="true" />
          <span className="picker-label">{triggerLabel}</span>
          <Icon name="chevron" size={12} className="picker-chev" />
        </button>
        {open ? (
          <div className="picker-menu" role="listbox" id={listId}>
            {options.map((id) => (
              <button
                key={id}
                type="button"
                role="option"
                aria-selected={id === value}
                className={`picker-menu-item${id === value ? " active" : ""}${id === "full" ? " danger" : ""}`}
                onClick={() => tryPick(id)}
              >
                <span className={dotClass(id)} aria-hidden="true" />
                <span className="picker-menu-text">
                  <span className="picker-menu-label">{t(`runPolicy.${id}.label`)}</span>
                  <span className="picker-menu-hint">{t(`runPolicy.${id}.hint`)}</span>
                </span>
                {id === value ? <Icon name="check" size={12} /> : null}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <FullPermissionConfirmModal
        open={fullOpen}
        titleId="run-policy-full-title"
        onClose={() => setFullOpen(false)}
        onConfirm={confirmFull}
      />
    </>
  );
}

export { isDefaultRunPolicy };
