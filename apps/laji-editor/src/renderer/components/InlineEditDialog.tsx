// Prompt for Cmd+Shift+K inline edit instruction (desktop equivalent of VS Code input box).

import { useEffect, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";

interface Props {
  onSubmit(instruction: string): void;
  onClose(): void;
}

export function InlineEditDialog({ onSubmit, onClose }: Props) {
  const t = useT();
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const submit = () => {
    const text = value.trim();
    if (text === "") {
      onClose();
      return;
    }
    onSubmit(text);
  };

  return (
    <div className="nd-overlay nd-overlay-center" onMouseDown={onClose}>
      <div
        className="nd-dialog nd-inline-edit-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="inline-edit-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="nd-mcp-dialog-head">
          <h2 id="inline-edit-title">{t("inlineEdit.title")}</h2>
          <button type="button" className="icon-btn" aria-label={t("common.cancel")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>
        <p className="nd-muted nd-inline-edit-hint">{t("inlineEdit.hint")}</p>
        <input
          ref={inputRef}
          className="nd-input wide"
          value={value}
          placeholder={t("inlineEdit.placeholder")}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submit();
            }
          }}
        />
        <footer className="nd-mcp-dialog-foot">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={submit}>
            {t("inlineEdit.submit")}
          </button>
        </footer>
      </div>
    </div>
  );
}
