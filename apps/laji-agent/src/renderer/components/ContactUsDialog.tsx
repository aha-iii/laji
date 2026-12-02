// Help → Contact us: show support email with copy / mailto actions.

import { useCallback, useEffect, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";

export const CONTACT_EMAIL = "lucongming0108@gmail.com";

export interface ContactUsDialogProps {
  onClose(): void;
  onCopied?(): void;
}

export function ContactUsDialog({ onClose, onCopied }: ContactUsDialogProps) {
  const t = useT();
  const closeRef = useRef<HTMLButtonElement>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const copyEmail = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(CONTACT_EMAIL);
      setCopied(true);
      onCopied?.();
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard may be unavailable in some embed contexts */
    }
  }, [onCopied]);

  return (
    <div className="nd-overlay nd-overlay-center nd-confirm-overlay" onMouseDown={onClose}>
      <div
        className="nd-dialog nd-contact-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="nd-contact-title"
        aria-describedby="nd-contact-desc"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="nd-contact-inner">
          <div className="nd-contact-head">
            <div className="nd-contact-head-text">
              <span className="nd-contact-icon-badge" aria-hidden="true">
                <Icon name="message" size={18} />
              </span>
              <div>
                <h2 id="nd-contact-title">{t("help.contactUs.title")}</h2>
                <p id="nd-contact-desc" className="nd-contact-lead">
                  {t("help.contactUs.lead")}
                </p>
              </div>
            </div>
            <button
              ref={closeRef}
              type="button"
              className="nd-confirm-close"
              aria-label={t("common.cancel")}
              onClick={onClose}
            >
              <Icon name="x" size={14} />
            </button>
          </div>

          <div className="nd-contact-email-card">
            <span className="nd-contact-email-label">{t("help.contactUs.emailLabel")}</span>
            <div className="nd-contact-email-row">
              <a className="nd-contact-email" href={`mailto:${CONTACT_EMAIL}`}>
                {CONTACT_EMAIL}
              </a>
              <button
                type="button"
                className="nd-contact-copy-btn"
                aria-label={t("help.contactUs.copyEmail")}
                title={t("help.contactUs.copyEmail")}
                onClick={() => void copyEmail()}
              >
                <Icon name={copied ? "check" : "copy"} size={14} />
              </button>
            </div>
          </div>

          <div className="nd-confirm-actions nd-contact-actions">
            <button type="button" className="nd-confirm-btn nd-confirm-btn-cancel" onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button type="button" className="nd-confirm-btn nd-confirm-btn-primary" onClick={() => void copyEmail()}>
              {copied ? t("help.contactUs.copied") : t("help.contactUs.copyEmail")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
