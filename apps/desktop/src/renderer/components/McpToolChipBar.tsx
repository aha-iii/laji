// Cursor-style MCP tool chips: hover tooltip, click opens detail dialog.

import { useMemo, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";
import type { ToolInfoProto } from "@laji/client-core/shared/protocol";

import { mcpToolLocalName, schemaParamPreview, schemaProperties, toolKindKey } from "../../shared/mcp-tools";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { McpToolDetailDialog } from "./McpToolDetailDialog";

const COLLAPSED_MAX = 8;

interface Props {
  serverName: string;
  tools: ToolInfoProto[];
  compact?: boolean;
}

export function McpToolChipBar({ serverName, tools, compact = false }: Props) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<ToolInfoProto | null>(null);

  const collapsedMax = compact ? 4 : COLLAPSED_MAX;
  const visible = useMemo(() => (expanded ? tools : tools.slice(0, collapsedMax)), [expanded, tools, collapsedMax]);
  const hiddenCount = tools.length - collapsedMax;

  return (
    <>
      <div className="nd-mcp-tools-bar">
        <div className="nd-mcp-chips">
          {visible.map((tool) => (
            <McpToolChip key={tool.name} tool={tool} serverName={serverName} t={t} onOpen={() => setDetail(tool)} />
          ))}
        </div>
        {tools.length > collapsedMax ? (
          <button type="button" className="nd-mcp-chips-toggle" onClick={() => setExpanded((v) => !v)}>
            <Icon name="chevron" size={12} className={expanded ? "open" : ""} />
            {expanded ? t("connectors.tools.showLess") : t("connectors.tools.showMore", { count: hiddenCount })}
          </button>
        ) : null}
      </div>

      {detail !== null ? <McpToolDetailDialog tool={detail} serverName={serverName} onClose={() => setDetail(null)} /> : null}
    </>
  );
}

function McpToolChip({
  tool,
  serverName,
  t,
  onOpen,
}: {
  tool: ToolInfoProto;
  serverName: string;
  t: (k: MessageKey, p?: Record<string, string | number>) => string;
  onOpen(): void;
}) {
  const localName = mcpToolLocalName(tool.name, serverName);
  const kind = toolKindKey(tool.kind);
  const kindLabel =
    kind === "read_only"
      ? t("connectors.tool.kind.read_only")
      : kind === "write"
        ? t("connectors.tool.kind.write")
        : kind === "execute"
          ? t("connectors.tool.kind.execute")
          : t("connectors.tool.kind.unknown");
  const paramPreview = schemaParamPreview(tool.parameters_schema_json);
  const paramCount = schemaProperties(tool.parameters_schema_json).length;

  return (
    <span className="nd-mcp-chip-wrap">
      <button type="button" className="nd-mcp-chip" onClick={onOpen}>
        {localName}
      </button>
      <span className="nd-mcp-chip-tip" role="tooltip">
        <strong>{localName}</strong>
        <span className="nd-mcp-chip-tip-kind">{kindLabel}</span>
        {paramCount > 0 ? (
          <span className="nd-mcp-chip-tip-params">
            {t("connectors.tool.paramsPreview", { names: paramPreview, count: paramCount })}
          </span>
        ) : null}
        {tool.description !== "" ? <span className="nd-mcp-chip-tip-desc">{tool.description}</span> : null}
        <span className="nd-mcp-chip-tip-hint">{t("connectors.tool.clickDetail")}</span>
      </span>
    </span>
  );
}
