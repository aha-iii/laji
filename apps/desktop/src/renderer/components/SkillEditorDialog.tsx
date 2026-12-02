// Create or edit a SKILL.md (YAML front matter + Markdown body).

import { useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { SkillScope } from "../../shared/desktop-messages";
import { defaultSkillTemplate, validateSkill } from "../../shared/skill-format";
import { useT } from "../i18n";

export type SkillEditorMode = "add" | "edit";

interface Props {
  mode: SkillEditorMode;
  scope: SkillScope;
  name?: string;
  initialText?: string;
  busy: boolean;
  onClose(): void;
  onSave(text: string, scope: SkillScope, previousName?: string): void;
}

export function SkillEditorDialog({ mode, scope, name, initialText, busy, onClose, onSave }: Props) {
  const t = useT();
  const [text, setText] = useState(initialText ?? defaultSkillTemplate(name ?? "my-skill"));
  const [error, setError] = useState<string | null>(null);

  const title = mode === "add" ? t("skills.editor.addTitle") : t("skills.editor.editTitle", { name: name ?? "" });

  const submit = () => {
    const problem = validateSkill(text);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    onSave(text, scope, mode === "edit" ? name : undefined);
  };

  return (
    <div className="nd-overlay" onMouseDown={busy ? undefined : onClose}>
      <div className="nd-dialog nd-skill-editor-dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-mcp-dialog-head">
          <h2>{title}</h2>
          <button type="button" className="icon-btn" disabled={busy} aria-label={t("skills.editor.cancel")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>

        <div className="nd-skill-editor-meta">
          <p className="hint">{t("skills.editor.hint")}</p>
        </div>

        <div className="nd-skill-editor-body">
          <textarea
            className="nd-skill-editor-text"
            value={text}
            readOnly={busy}
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
            aria-label={t("skills.editor.aria")}
          />
        </div>

        {error ? <p className="nd-skill-editor-error error-text">{error}</p> : null}

        <footer className="nd-mcp-dialog-foot">
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onClose}>
            {t("skills.editor.cancel")}
          </button>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={submit}>
            {busy ? t("skills.editor.saving") : t("skills.editor.save")}
          </button>
        </footer>
      </div>
    </div>
  );
}
