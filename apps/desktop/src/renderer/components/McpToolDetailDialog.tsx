// Modal: one MCP tool — description, kind, parameters.
// Portaled to document.body so card overflow/transform does not clip or offset the overlay.

import { createPortal } from "react-dom";

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { ToolInfoProto } from "@laji/client-core/shared/protocol";

import { mcpToolLocalName, schemaProperties, toolKindKey } from "../../shared/mcp-tools";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";

interface Props {
  tool: ToolInfoProto;
  serverName: string;
  onClose(): void;
}

export function McpToolDetailDialog({ tool, serverName, onClose }: Props) {
  const t = useT();
  const localName = mcpToolLocalName(tool.name, serverName);
  const kind = toolKindKey(tool.kind);
  const kindLabel = toolKindLabel(t, kind);
  const params = schemaProperties(tool.parameters_schema_json);

  return createPortal(
    <div className="nd-overlay nd-overlay-center" onMouseDown={onClose}>
      <div className="nd-dialog nd-mcp-tool-dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-mcp-dialog-head">
          <div>
            <h2>{localName}</h2>
            <p className="nd-mcp-dialog-sub">
              <code>{tool.name}</code> · {kindLabel}
            </p>
          </div>
          <button type="button" className="icon-btn" aria-label={t("connectors.form.cancel")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>

        <div className="nd-mcp-tool-dialog-body">
          {tool.description !== "" ? (
            <section className="nd-mcp-tool-section">
              <h3>{t("connectors.tool.section.desc")}</h3>
              <p className="nd-mcp-tool-desc-block">{tool.description}</p>
            </section>
          ) : null}

          <section className="nd-mcp-tool-section">
            <h3>{t("connectors.tool.section.params")}</h3>
            {params.length > 0 ? (
              <table className="nd-mcp-tool-params">
                <thead>
                  <tr>
                    <th>{t("connectors.tool.param.name")}</th>
                    <th>{t("connectors.tool.param.type")}</th>
                    <th>{t("connectors.tool.param.required")}</th>
                  </tr>
                </thead>
                <tbody>
                  {params.map((p) => (
                    <tr key={p.name}>
                      <td>
                        <code>{p.name}</code>
                        {p.description ? <span className="nd-mcp-param-desc">{p.description}</span> : null}
                      </td>
                      <td>{p.type}</td>
                      <td>{p.required ? t("connectors.tool.param.yes") : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : tool.parameters_schema_json && tool.parameters_schema_json.trim() !== "" && tool.parameters_schema_json !== "{}" ? (
              <pre className="nd-mcp-tool-schema">{tool.parameters_schema_json}</pre>
            ) : (
              <p className="nd-mcp-tool-no-params">{t("connectors.tool.noParams")}</p>
            )}
          </section>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function toolKindLabel(t: (k: MessageKey) => string, kind: ReturnType<typeof toolKindKey>): string {
  switch (kind) {
    case "read_only":
      return t("connectors.tool.kind.read_only");
    case "write":
      return t("connectors.tool.kind.write");
    case "execute":
      return t("connectors.tool.kind.execute");
    default:
      return t("connectors.tool.kind.unknown");
  }
}
