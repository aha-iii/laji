// Built-in tool inventory from tools/manifest.json + live ListTools.

import { useMemo } from "react";

import { toolShortName } from "@laji/client-core/shared/args";
import type { ToolInfoProto } from "@laji/client-core/shared/protocol";

import manifest from "../../shared/builtin-tools-manifest.json";
import { Icon } from "@nerve-ext/webview/components/Icon";
import { useT } from "../i18n";

interface ManifestGroup {
  id: string;
  label_en: string;
  label_zh: string;
  tools: string[];
}

interface Props {
  tools: ToolInfoProto[];
}

function isZh(locale: string): boolean {
  return locale.startsWith("zh");
}

export function BuiltinToolsPanel({ tools }: Props) {
  const t = useT();
  const locale = typeof document !== "undefined" ? document.documentElement.lang || "en" : "en";
  const zh = isZh(locale);

  const byName = useMemo(() => {
    const map = new Map<string, ToolInfoProto>();
    for (const tool of tools) {
      if (tool.name.startsWith("builtin:")) map.set(tool.name, tool);
    }
    return map;
  }, [tools]);

  const groups = (manifest.groups ?? []) as ManifestGroup[];
  const planned = (manifest.planned ?? []) as { name: string; label_en: string; label_zh: string }[];
  const builtinCount = byName.size;

  if (builtinCount === 0) return null;

  return (
    <section className="nd-builtin-tools" aria-label={t("connectors.builtin.aria")}>
      <div className="nd-builtin-tools-head">
        <div>
          <h2 className="nd-builtin-tools-title">{t("connectors.builtin.title")}</h2>
          <p className="nd-builtin-tools-sub">{t("connectors.builtin.subtitle", { count: builtinCount })}</p>
        </div>
        <span className="nd-cap-hub-badge nd-builtin-tools-badge">{builtinCount}</span>
      </div>

      <div className="nd-builtin-tools-groups">
        {groups.map((group) => {
          const items = group.tools.filter((name) => byName.has(name));
          if (items.length === 0) return null;
          return (
            <div key={group.id} className="nd-builtin-tools-group">
              <h3 className="nd-builtin-tools-group-title">{zh ? group.label_zh : group.label_en}</h3>
              <div className="nd-builtin-tools-chips">
                {items.map((name) => {
                  const tool = byName.get(name)!;
                  const short = toolShortName(name);
                  return (
                    <span key={name} className="nd-builtin-tool-chip" title={tool.description || name}>
                      <Icon name="check" size={10} />
                      {short}
                    </span>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {planned.length > 0 && (
        <details className="nd-builtin-tools-planned">
          <summary>{t("connectors.builtin.planned")}</summary>
          <div className="nd-builtin-tools-chips">
            {planned.map((p) => (
              <span key={p.name} className="nd-builtin-tool-chip planned" title={p.name}>
                {zh ? p.label_zh : p.label_en}
              </span>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}
