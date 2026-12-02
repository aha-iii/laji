// MCP tool tags: flat wrap layout, name opens detail, status dot toggles enable.

import { useMemo, useState } from "react";

import type { ToolInfoProto } from "@laji/client-core/shared/protocol";

import {
  mcpToolDisplayDescription,
  mcpToolIsEnabled,
  mcpToolLocalName,
  schemaParamPreview,
  schemaProperties,
} from "../../shared/mcp-tools";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { McpToolDetailDialog } from "./McpToolDetailDialog";

const COLLAPSED_MAX = 8;

interface Props {
  serverName: string;
  tools: ToolInfoProto[];
  compact?: boolean;
  toggling?: boolean;
  onToggleTool?(localName: string, enabled: boolean): void;
}

export function McpToolChipBar({ serverName, tools, compact = false, toggling = false, onToggleTool }: Props) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<ToolInfoProto | null>(null);

  const collapsedMax = compact ? 4 : COLLAPSED_MAX;
  const visible = useMemo(() => (expanded ? tools : tools.slice(0, collapsedMax)), [expanded, tools, collapsedMax]);
  const hiddenCount = tools.length - collapsedMax;
  return (
    <>
      <div className="nd-mcp-tools-bar">
        <div className="nd-mcp-tags">
          {visible.map((tool) => (
            <McpToolTag
              key={tool.name}
              tool={tool}
              serverName={serverName}
              t={t}
              toggling={toggling}
              onOpen={() => setDetail(tool)}
              onToggle={onToggleTool}
            />
          ))}
        </div>
        {tools.length > collapsedMax ? (
          <button type="button" className="nd-mcp-chips-toggle" onClick={() => setExpanded((v) => !v)}>
            {expanded ? t("connectors.tools.showLess") : t("connectors.tools.showMore", { count: hiddenCount })}
          </button>
        ) : null}
      </div>

      {detail !== null ? <McpToolDetailDialog tool={detail} serverName={serverName} onClose={() => setDetail(null)} /> : null}
    </>
  );
}

function McpToolTag({
  tool,
  serverName,
  t,
  toggling,
  onOpen,
  onToggle,
}: {
  tool: ToolInfoProto;
  serverName: string;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
  toggling: boolean;
  onOpen(): void;
  onToggle?(localName: string, enabled: boolean): void;
}) {
  const localName = mcpToolLocalName(tool.name, serverName);
  const enabled = mcpToolIsEnabled(tool);
  const paramPreview = schemaParamPreview(tool.parameters_schema_json);
  const paramCount = schemaProperties(tool.parameters_schema_json).length;
  const description = mcpToolDisplayDescription(tool.description, localName);
  const canToggle = onToggle !== undefined;

  return (
    <span className={`nd-mcp-tag-wrap${enabled ? "" : " off"}`}>
      <span className="nd-mcp-tag">
        <span className="nd-mcp-tag-name-wrap">
          <button type="button" className="nd-mcp-tag-label" onClick={onOpen}>
            {localName}
          </button>
          <span className="nd-mcp-chip-tip" role="tooltip">
            <strong>{localName}</strong>
            {description !== "" ? <span className="nd-mcp-chip-tip-desc">{description}</span> : null}
            {paramCount > 0 ? (
              <span className="nd-mcp-chip-tip-params">
                {t("connectors.tool.paramsPreview", { names: paramPreview, count: paramCount })}
              </span>
            ) : null}
            <span className="nd-mcp-chip-tip-hint">{t("connectors.tool.clickDetail")}</span>
          </span>
        </span>
        {canToggle ? (
          <button
            type="button"
            className="nd-mcp-tag-dot"
            aria-pressed={enabled}
            disabled={toggling}
            aria-label={enabled ? t("connectors.tool.disable") : t("connectors.tool.enable")}
            title={enabled ? t("connectors.tool.disable") : t("connectors.tool.enable")}
            onClick={(e) => {
              e.stopPropagation();
              onToggle(localName, !enabled);
            }}
          >
            {enabled ? <TagDotOn /> : <TagDotOff />}
          </button>
        ) : null}
      </span>
    </span>
  );
}

function TagDotOn() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="3.5" fill="currentColor" />
    </svg>
  );
}

function TagDotOff() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="3.5" fill="none" stroke="currentColor" strokeWidth="1.25" />
      <line x1="5.2" y1="10.8" x2="10.8" y2="5.2" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
    </svg>
  );
}
