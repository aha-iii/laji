// Create or edit an expert persona markdown (YAML front matter + body).

import { useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { defaultExpertTemplate, validateExpert } from "../../shared/expert-format";
import { useT } from "../i18n";

export type ExpertEditorMode = "add" | "edit";

interface Props {
  mode: ExpertEditorMode;
  expertId?: string;
  initialText?: string;
  busy: boolean;
  onClose(): void;
  onSave(text: string, previousId?: string): void;
}

export function ExpertEditorDialog({ mode, expertId, initialText, busy, onClose, onSave }: Props) {
  const t = useT();
  const [text, setText] = useState(initialText ?? defaultExpertTemplate());
  const [error, setError] = useState<string | null>(null);

  const title =
    mode === "add" ? t("experts.editor.addTitle") : t("experts.editor.editTitle", { name: expertId ?? "" });

  const submit = () => {
    const problem = validateExpert(text);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    onSave(text, mode === "edit" ? expertId : undefined);
  };

  return (
    <div className="nd-overlay" onMouseDown={busy ? undefined : onClose}>
      <div className="nd-dialog nd-skill-editor-dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-mcp-dialog-head">
          <h2>{title}</h2>
          <button type="button" className="icon-btn" disabled={busy} aria-label={t("experts.editor.cancel")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>

        <div className="nd-skill-editor-body">
          <textarea
            className="nd-skill-editor-text"
            value={text}
            readOnly={busy}
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
            aria-label={t("experts.editor.aria")}
          />
        </div>

        {error ? <p className="nd-skill-editor-error error-text">{error}</p> : null}

        <footer className="nd-mcp-dialog-foot">
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onClose}>
            {t("experts.editor.cancel")}
          </button>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={submit}>
            {busy ? t("experts.editor.saving") : t("experts.editor.save")}
          </button>
        </footer>
      </div>
    </div>
  );
}
