// Modal: one MCP tool — description, kind, parameters.
// Portaled to document.body so card overflow/transform does not clip or offset the overlay.

import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { ToolInfoProto } from "@laji/client-core/shared/protocol";

import {
  mcpToolDisplayDescription,
  mcpToolLocalName,
  schemaProperties,
  schemaRejectsExtraProps,
  type SchemaProperty,
} from "../../shared/mcp-tools";
import { useT } from "../i18n";

interface Props {
  tool: ToolInfoProto;
  serverName: string;
  onClose(): void;
}

interface ConstraintPair {
  key: string;
  value: string;
}

/** constraints 字符串（`maxLength: 120`）拆成键值对，展示用。 */
function constraintPairs(param: SchemaProperty): ConstraintPair[] {
  return (param.constraints ?? []).map((c) => {
    const i = c.indexOf(": ");
    return i > 0 ? { key: c.slice(0, i), value: c.slice(i + 2) } : { key: c, value: "" };
  });
}

/**
 * 从 description 解析枚举标签对，兼容多种书写形态：
 * `码值: 2=总经理; 3=高级销售总监`、`2：总经理3：高级销售总监4：…`（全角冒号、无分隔符）。
 * 扫描所有 `数字 + (=/：/:)` 锚点，标签取到下一个锚点之前。
 */
function enumLabelMap(param: SchemaProperty): Map<string, string> {
  const map = new Map<string, string>();
  const desc = param.description ?? "";
  if (!desc) return map;
  const anchors: { code: string; start: number; labelStart: number }[] = [];
  for (const m of desc.matchAll(/(\d+)\s*[=＝：:]\s*/g)) {
    if (!m[1]) continue;
    anchors.push({ code: m[1], start: m.index ?? 0, labelStart: (m.index ?? 0) + m[0].length });
  }
  for (const [i, anchor] of anchors.entries()) {
    const end = anchors[i + 1]?.start ?? desc.length;
    const label = desc
      .slice(anchor.labelStart, end)
      .replace(/[;；,，。.\s]+$/g, "")
      .split(/[。．]/, 1).join("")
      .replace(/码值\s*[:：]?\s*$/g, "")
      .trim();
    if (label !== "") map.set(anchor.code, label);
  }
  return map;
}

function typeText(param: SchemaProperty): string {
  return param.itemType !== undefined ? `${param.type}<${param.itemType}>` : param.type;
}

/** 属性列的一行：`key | value`。 */
function PropRow({ k, children }: { k?: string; children: ReactNode }) {
  return (
    <tr>
      {k !== undefined ? <td className="nd-mcp-prop-key">{k}</td> : null}
      {children}
    </tr>
  );
}

/** 属性子表格：约束键值 + 枚举展开 + 子字段。无边框、列对齐。 */
function PropTable({ param }: { param: SchemaProperty }) {
  const t = useT();
  const pairs = constraintPairs(param);
  const hasEnum = param.enumValues !== undefined && param.enumValues.length > 0;
  const hasChildren = param.children !== undefined && param.children.length > 0;
  if (pairs.length === 0 && !hasEnum && !hasChildren && param.defaultValue === undefined) {
    return <span className="nd-mcp-prop-none">{t("connectors.tool.noProps")}</span>;
  }
  const scroll = hasChildren && param.children!.length > 4;
  const table = (
    <table className="nd-mcp-prop-table">
      <tbody>
        {pairs.map((p) => (
          <PropRow key={p.key} k={p.key}>
            <td className="nd-mcp-prop-val">
              <code>{p.value}</code>
            </td>
          </PropRow>
        ))}
        {param.defaultValue !== undefined ? (
          <PropRow k="default">
            <td className="nd-mcp-prop-val">
              <code>{param.defaultValue}</code>
            </td>
          </PropRow>
        ) : null}
        {hasEnum ? (
          <>
            <PropRow k={t("connectors.tool.param.enumKey")}>
              <td className="nd-mcp-prop-val">{t("connectors.tool.param.count", { count: param.enumValues!.length })}</td>
            </PropRow>
            {(() => {
              const labels = enumLabelMap(param);
              return param.enumValues!.map((v) => (
                <PropRow key={v}>
                  <td className="nd-mcp-prop-code">
                    <code>{v}</code>
                  </td>
                  {labels.has(v) ? <td className="nd-mcp-prop-name">{labels.get(v)}</td> : null}
                </PropRow>
              ));
            })()}
          </>
        ) : null}
        {hasChildren
          ? param.children!.map((child) => (
              <PropRow key={child.name}>
                <td className="nd-mcp-prop-code">
                  <code>{child.name}</code>
                </td>
                <td className="nd-mcp-prop-name">{child.description ?? ""}</td>
                <td className="nd-mcp-prop-req">{child.required ? t("connectors.tool.param.required") : ""}</td>
              </PropRow>
            ))
          : null}
      </tbody>
    </table>
  );
  return scroll ? <div className="nd-mcp-prop-scroll">{table}</div> : table;
}

function PropCell({ param }: { param: SchemaProperty }) {
  return (
    <td className="nd-mcp-prop-cell">
      <PropTable param={param} />
    </td>
  );
}

export function McpToolDetailDialog({ tool, serverName, onClose }: Props) {
  const t = useT();
  const [view, setView] = useState<"summary" | "json">("summary");
  const localName = mcpToolLocalName(tool.name, serverName);
  const description = mcpToolDisplayDescription(tool.description, localName);
  const params = schemaProperties(tool.parameters_schema_json);
  const strict = schemaRejectsExtraProps(tool.parameters_schema_json);
  let prettySchema = "";
  if (view === "json") {
    try {
      const parsed = JSON.parse(tool.parameters_schema_json ?? "{}") as unknown;
      prettySchema = JSON.stringify(parsed, null, 2);
    } catch {
      prettySchema = tool.parameters_schema_json ?? "{}";
    }
  }

  return createPortal(
    <div className="nd-overlay nd-overlay-center" onMouseDown={onClose}>
      <div className="nd-dialog nd-mcp-tool-dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-mcp-dialog-head">
          <h2>{localName}</h2>
          <div className="nd-mcp-view-seg" role="tablist">
            <button type="button" className={view === "summary" ? "on" : ""} onClick={() => setView("summary")}>
              {t("connectors.tool.view.summary")}
            </button>
            <button type="button" className={view === "json" ? "on" : ""} onClick={() => setView("json")}>
              {t("connectors.tool.view.json")}
            </button>
          </div>
          <button type="button" className="icon-btn" aria-label={t("connectors.form.cancel")} onClick={onClose}>
            <Icon name="x" size={14} />
          </button>
        </header>

        <div className="nd-mcp-tool-dialog-body">
          {view === "json" ? (
            <section className="nd-mcp-tool-section">
              <h3>{t("connectors.tool.schemaRaw")}</h3>
              <pre className="nd-mcp-tool-schema">{prettySchema}</pre>
            </section>
          ) : (
            <>
              {description !== "" ? (
                <section className="nd-mcp-tool-section">
                  <h3>{t("connectors.tool.section.desc")}</h3>
                  <p className="nd-mcp-tool-desc-block">{description}</p>
                </section>
              ) : null}

              <section className="nd-mcp-tool-section">
                <div className="nd-mcp-params-head">
                  <h3>{t("connectors.tool.section.params")}</h3>
                  {strict ? (
                    <span className="nd-mcp-strict-tag" title={t("connectors.tool.strictExtra")}>
                      ⓘ {t("connectors.tool.strictTag")}
                    </span>
                  ) : null}
                </div>
                {params.length > 0 ? (
                  <table className="nd-mcp-tool-params">
                    <colgroup>
                      <col style={{ width: "15%" }} />
                      <col style={{ width: "11%" }} />
                      <col style={{ width: "6%" }} />
                      <col style={{ width: "68%" }} />
                    </colgroup>
                    <thead>
                      <tr>
                        <th>{t("connectors.tool.param.name")}</th>
                        <th>{t("connectors.tool.param.type")}</th>
                        <th>{t("connectors.tool.param.required")}</th>
                        <th>{t("connectors.tool.param.properties")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {params.map((p) => (
                        <tr key={p.name}>
                          <td>
                            <code>{p.name}</code>
                            {p.description ? <span className="nd-mcp-param-desc">{p.description}</span> : null}
                          </td>
                          <td>
                            <span className="nd-mcp-type-chip">{typeText(p)}</span>
                          </td>
                          <td>
                            {p.required ? (
                              <span className="nd-mcp-req-dot">● {t("connectors.tool.param.required")}</span>
                            ) : (
                              <span className="nd-mcp-dash">—</span>
                            )}
                          </td>
                          <PropCell param={p} />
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
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
