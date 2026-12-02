import { useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "./Icon";
import { useT } from "../i18n";
import { expertAvatarHue } from "../subagent-expert-mark";
import { ExpertMarkGlyph } from "./ExpertMarkGlyph";

export type ComposerToolKind = "skill" | "mcp" | "expert";

export interface ComposerToolMenuItem {
  /** Skill/connector name; expert catalog id. */
  id: string;
  label: string;
  /** Secondary line: description, tool count, transport… */
  hint?: string;
  /** Connector connection state (right side when not enabled). */
  status?: "online" | "error" | "pending";
  /** Origin tag (skill: 内置/市场…, connector: 用户/项目). */
  tag?: string;
  /** Expert avatar hue source; defaults to `id`. */
  markId?: string;
}

interface Props {
  kind: ComposerToolKind;
  /** Full catalog (enabled + disabled), not just the current picks. */
  items: readonly ComposerToolMenuItem[];
  enabledIds: readonly string[];
  disabled?: boolean;
  onToggle(id: string, next: boolean): void;
  onClear(): void;
  /** Bottom entry: 召唤更多专家 / 安装更多 Skill / 管理 MCP 连接器. */
  onFooterAction?(): void;
}

function searchPlaceholderKey(kind: ComposerToolKind) {
  if (kind === "skill") return "composer.tools.searchSkill" as const;
  if (kind === "mcp") return "composer.tools.searchConnector" as const;
  return "composer.tools.searchExpert" as const;
}

function footerKey(kind: ComposerToolKind) {
  if (kind === "skill") return "composer.tools.footerSkill" as const;
  if (kind === "mcp") return "composer.tools.footerConnector" as const;
  return "composer.tools.footerExpert" as const;
}

function statusTextKey(kind: ComposerToolKind, status: NonNullable<ComposerToolMenuItem["status"]>) {
  if (kind !== "mcp") return null;
  if (status === "online") return "composer.tools.statusOnline" as const;
  if (status === "pending") return "composer.tools.statusPending" as const;
  return "composer.tools.statusError" as const;
}

/**
 * Searchable tool menu that replaced the "enabled chips only" count panel:
 * header (已启用 N · 全部移除) → search → full toggleable list → 底部入口.
 */
export function ComposerToolMenu({ kind, items, enabledIds, disabled, onToggle, onClear, onFooterAction }: Props) {
  const t = useT();
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const enabled = useMemo(() => new Set(enabledIds), [enabledIds]);

  const q = query.trim().toLowerCase();
  const visible = useMemo(() => {
    if (!q) return items;
    return items.filter((item) => `${item.label} ${item.hint ?? ""}`.toLowerCase().includes(q));
  }, [items, q]);

  // Wheel inside the menu must not chain-scroll the page behind it (fixed portal).
  useEffect(() => {
    const menu = rootRef.current;
    if (!menu) return;
    const list = menu.querySelector<HTMLElement>(".composer-tool-menu-list");
    if (!list) return;
    const onWheel = (e: WheelEvent) => {
      if (list.scrollHeight <= list.clientHeight) {
        e.preventDefault();
        return;
      }
      if ((e.deltaY < 0 && list.scrollTop <= 0) || (e.deltaY > 0 && list.scrollTop + list.clientHeight >= list.scrollHeight)) {
        e.preventDefault();
      }
    };
    list.addEventListener("wheel", onWheel, { passive: false });
    return () => list.removeEventListener("wheel", onWheel);
  }, []);

  return (
    <div ref={rootRef} className="composer-tool-menu">
      <div className="composer-tool-menu-head">
        <span className="composer-tool-menu-head-title">{t("composer.tools.enabled", { n: enabledIds.length })}</span>
        <button
          type="button"
          className="composer-tool-menu-clear"
          disabled={disabled || enabledIds.length === 0}
          onClick={onClear}
        >
          {t("composer.tools.clearOverflow")}
        </button>
      </div>
      <div className="composer-tool-menu-search">
        <Icon name="search" size={12} className="composer-tool-menu-search-icon" />
        <input
          type="search"
          value={query}
          disabled={disabled}
          placeholder={t(searchPlaceholderKey(kind))}
          aria-label={t(searchPlaceholderKey(kind))}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && query) {
              e.stopPropagation();
              setQuery("");
            }
          }}
        />
      </div>
      <div className="composer-tool-menu-list" role="listbox" aria-multiselectable>
        {visible.length === 0 ? (
          <div className="composer-tool-menu-empty">{t("composer.tools.searchEmpty", { q: query.trim() })}</div>
        ) : (
          visible.map((item) => {
            const on = enabled.has(item.id);
            const statusKey = item.status ? statusTextKey(kind, item.status) : null;
            return (
              <div
                key={item.id}
                role="option"
                aria-selected={on}
                className={`composer-tool-menu-row${on ? " is-on" : ""}`}
                title={item.hint ?? item.label}
                onClick={() => {
                  if (!disabled) onToggle(item.id, !on);
                }}
              >
                {kind === "expert" ? (
                  <span
                    className="composer-tool-menu-mark is-expert"
                    style={{ ["--expert-h" as string]: String(expertAvatarHue(item.markId ?? item.id)) }}
                  >
                    <ExpertMarkGlyph id={item.markId ?? item.id} />
                  </span>
                ) : (
                  <span className="composer-tool-menu-mark">
                    <Icon name={kind === "skill" ? "skill" : "plug"} size={11} />
                  </span>
                )}
                <span className="composer-tool-menu-text">
                  <span className="composer-tool-menu-label">{item.label}</span>
                  {item.hint ? <span className="composer-tool-menu-hint">{item.hint}</span> : null}
                </span>
                {on ? (
                  <>
                    <span className="composer-tool-menu-check" aria-hidden>
                      <Icon name="check" size={13} />
                    </span>
                    <button
                      type="button"
                      className="composer-tool-menu-remove"
                      aria-label={t("composer.tools.rowRemove", { name: item.label })}
                      title={t("composer.tools.rowRemove", { name: item.label })}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!disabled) onToggle(item.id, false);
                      }}
                    >
                      <Icon name="x" size={11} />
                    </button>
                  </>
                ) : item.tag ? (
                  <span className="composer-tool-menu-tag">{item.tag}</span>
                ) : statusKey ? (
                  <span className={`composer-tool-menu-tag is-${item.status}`}>{t(statusKey)}</span>
                ) : null}
              </div>
            );
          })
        )}
      </div>
      {onFooterAction ? (
        <>
          <div className="composer-tool-menu-divider" aria-hidden />
          <button type="button" className="composer-tool-menu-foot" disabled={disabled} onClick={onFooterAction}>
            <Icon name="externalLaunch" size={13} className="composer-tool-menu-foot-icon" />
            <span>{t(footerKey(kind))}</span>
          </button>
        </>
      ) : null}
    </div>
  );
}
