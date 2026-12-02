// Edit MCP connectors as Cursor-style JSON.
// Modes: "add" / "edit" edit one server ({ "name": { ... } }); "bulk" edits the whole document.

import { useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { emptyCursorDocument, formatDocumentJson, formatSingleServerJson, newServerJsonTemplate } from "../../shared/mcp-cursor-json";
import type { CursorMcpDocument, CursorMcpServerEntry } from "../../shared/mcp-cursor-json";
import { useT } from "../i18n";
import { JsonEditor } from "./JsonEditor";

export type McpJsonDialogMode = "add" | "edit" | "bulk";

interface Props {
  mode: McpJsonDialogMode;
  name?: string;
  entry?: CursorMcpServerEntry;
  /** Bulk mode: the current whole document to edit. */
  document?: CursorMcpDocument;
  busy: boolean;
  onClose(): void;
  onSave(text: string, previousName?: string): void;
}

export function McpJsonDialog({ mode, name, entry, document, busy, onClose, onSave }: Props) {
  const t = useT();
  const initial =
    mode === "bulk"
      ? formatDocumentJson(document ?? emptyCursorDocument())
      : mode === "edit" && name !== undefined && entry !== undefined
        ? formatSingleServerJson(name, entry)
        : newServerJsonTemplate();
  const [text, setText] = useState(initial);

  const title =
    mode === "add"
      ? t("connectors.json.addTitle")
      : mode === "bulk"
        ? t("connectors.json.bulkTitle")
        : t("connectors.json.editTitle", { name: name ?? "" });

  const submit = () => {
    onSave(text, mode === "edit" ? name : undefined);
  };

  return (
    <div className="nd-overlay" onMouseDown={busy ? undefined : onClose}>
      <div className="nd-dialog nd-mcp-json-dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-mcp-dialog-head">
          <h2>{title}</h2>
          <button type="button" className="icon-btn" disabled={busy} aria-label={t("connectors.form.cancel")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>

        <div className="nd-mcp-json-body">
          <JsonEditor value={text} onChange={setText} readOnly={busy} />
        </div>

        <footer className="nd-mcp-dialog-foot">
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onClose}>
            {t("connectors.form.cancel")}
          </button>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={submit}>
            {busy ? t("connectors.form.saving") : t("connectors.form.save")}
          </button>
        </footer>
      </div>
    </div>
  );
}
