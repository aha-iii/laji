// Rename a sidebar session row (replaces window.prompt, which is unreliable in Electron).

import { useEffect, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";

interface Props {
  initialTitle: string;
  busy?: boolean;
  onSubmit(title: string): void;
  onClose(): void;
}

export function TaskRenameDialog({ initialTitle, busy = false, onSubmit, onClose }: Props) {
  const t = useT();
  const [value, setValue] = useState(initialTitle);
  const inputRef = useRef<HTMLInputElement>(null);
  const canSave = value.trim() !== "" && !busy;

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const submit = () => {
    if (!canSave) return;
    onSubmit(value.trim());
  };

  return (
    <div className="nd-overlay nd-overlay-center nd-confirm-overlay" onMouseDown={busy ? undefined : onClose}>
      <div
        className="nd-dialog nd-inline-edit-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="task-rename-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="nd-mcp-dialog-head">
          <h2 id="task-rename-title">{t("sidebar.tasks.menu.rename")}</h2>
          <button type="button" className="icon-btn" aria-label={t("common.cancel")} disabled={busy} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>
        <input
          ref={inputRef}
          className="nd-input wide"
          value={value}
          placeholder={t("sidebar.tasks.menu.renamePrompt")}
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submit();
            }
          }}
        />
        <footer className="nd-rename-dialog-foot">
          <button type="button" className="nd-auto-btn" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="nd-auto-btn primary" disabled={!canSave} onClick={submit}>
            {t("sidebar.tasks.menu.renameSave")}
          </button>
        </footer>
      </div>
    </div>
  );
}
