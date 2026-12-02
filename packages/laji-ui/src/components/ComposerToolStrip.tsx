import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Icon } from "./Icon";
import { ComposerToolMenu, type ComposerToolMenuItem } from "./ComposerToolMenu";
import { useT } from "../i18n";
import { expertAvatarHue } from "../subagent-expert-mark";
import { ExpertMarkGlyph } from "./ExpertMarkGlyph";

const CHIP_GAP_PX = 6;
const MORE_CHIP_WIDTH_PX = 42;

type ChipKind = "skill" | "mcp" | "expert";

export interface ComposerCountExpert {
  id: string;
  name: string;
}

interface Props {
  skills: string[];
  connectors: string[];
  onRemoveSkill(name: string): void;
  onRemoveConnector(name: string): void;
  /** Wrap all chips instead of a single 50/50 row with +N overflow. */
  wrap?: boolean;
}

/** Drop common vendor prefixes so long connector IDs stay readable. */
export function shortToolChipName(name: string): string {
  const prefixes = ["recloud-mcp-", "recloud-", "nerve-"];
  for (const prefix of prefixes) {
    if (name.startsWith(prefix) && name.length > prefix.length + 2) {
      return name.slice(prefix.length);
    }
  }
  return name;
}

interface ToolChipProps {
  kind: ChipKind;
  name: string;
  /** Expert catalog id; drives avatar hue / letter. */
  chipId?: string;
  onRemove?(): void;
  measure?: boolean;
}

function chipRemoveLabel(kind: ChipKind, name: string, t: ReturnType<typeof useT>): string {
  if (kind === "skill") return t("composer.skills.remove", { name });
  if (kind === "mcp") return t("composer.connectors.remove", { name });
  return t("composer.experts.remove", { name });
}

function ToolChip({ kind, name, chipId, onRemove, measure = false }: ToolChipProps) {
  const t = useT();
  const removeLabel = chipRemoveLabel(kind, name, t);
  const markId = chipId ?? name;

  return (
    <span
      className={`composer-tool-chip composer-tool-chip-${kind}`}
      title={name}
      data-chip-measure={measure ? "" : undefined}
    >
      {kind === "expert" ? (
        <span
          className="composer-tool-chip-expert-mark"
          style={{ ["--expert-h" as string]: String(expertAvatarHue(markId)) }}
        >
          <ExpertMarkGlyph id={markId} />
        </span>
      ) : (
        <Icon name={kind === "skill" ? "skill" : "plug"} size={10} className="composer-tool-chip-icon" />
      )}
      <span className="composer-tool-chip-text">{kind === "expert" ? name : shortToolChipName(name)}</span>
      {onRemove ? (
        <button type="button" className="composer-tool-chip-x" aria-label={removeLabel} onClick={onRemove}>
          <Icon name="x" size={10} />
        </button>
      ) : null}
    </span>
  );
}

function computeVisibleCount(widths: readonly number[], available: number): number {
  if (widths.length === 0 || available <= 0) return 0;
  let used = 0;
  for (let i = 0; i < widths.length; i++) {
    const gap = i > 0 ? CHIP_GAP_PX : 0;
    const hiddenAfter = widths.length - (i + 1);
    const reserveMore = hiddenAfter > 0 ? MORE_CHIP_WIDTH_PX + CHIP_GAP_PX : 0;
    if (used + gap + widths[i] + reserveMore > available) return i;
    used += gap + widths[i];
  }
  return widths.length;
}

function useVisibleChipCount(items: readonly string[]) {
  const hostRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [visibleCount, setVisibleCount] = useState(items.length);

  useLayoutEffect(() => {
    const host = hostRef.current;
    const measure = measureRef.current;
    if (!host || !measure) return;

    const recompute = () => {
      if (items.length === 0) {
        setVisibleCount(0);
        return;
      }
      const chipEls = measure.querySelectorAll<HTMLElement>("[data-chip-measure]");
      const widths = Array.from(chipEls).map((el) => el.offsetWidth);
      const available = host.clientWidth;
      if (available <= 0) {
        setVisibleCount(items.length);
        return;
      }
      setVisibleCount(computeVisibleCount(widths, available));
    };

    recompute();
    const ro = new ResizeObserver(recompute);
    ro.observe(host);
    return () => ro.disconnect();
  }, [items]);

  return { hostRef, measureRef, visibleCount };
}

interface ToolChipOverflowProps {
  kind: ChipKind;
  hiddenCount: number;
  overflowItems: string[];
  onRemove(name: string): void;
}

/** Portal menu for +N hidden chips; avoids clipping inside the composer max-height row. */
function ToolChipOverflow({ kind, hiddenCount, overflowItems, onRemove }: ToolChipOverflowProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const menu = menuRef.current;
    if (!open || !anchor || !menu) return;

    const pad = 8;
    const anchorRect = anchor.getBoundingClientRect();
    const menuWidth = menu.offsetWidth;
    const menuHeight = menu.offsetHeight;

    let left = anchorRect.left;
    let top = anchorRect.top - menuHeight - 6;

    if (left + menuWidth > window.innerWidth - pad) {
      left = Math.max(pad, window.innerWidth - menuWidth - pad);
    }
    if (left < pad) left = pad;

    if (top < pad) {
      top = anchorRect.bottom + 6;
    }
    if (top + menuHeight > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - menuHeight - pad);
    }

    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }, [open, hiddenCount, overflowItems.length]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (anchorRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const clearOverflow = () => {
    for (const name of overflowItems) onRemove(name);
    setOpen(false);
  };

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={`composer-tool-chip composer-tool-chip-more${open ? " open" : ""}`}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((v) => !v)}
      >
        +{hiddenCount}
      </button>
      {open
        ? createPortal(
            <div ref={menuRef} className="composer-tool-overflow-menu composer-tool-overflow-menu-fixed" role="menu">
              <div className="composer-tool-overflow-head">
                <span>{t("composer.tools.overflowHead", { count: hiddenCount })}</span>
                <button type="button" className="composer-tool-overflow-clear" onClick={clearOverflow}>
                  {t("composer.tools.clearOverflow")}
                </button>
              </div>
              {overflowItems.map((name) => (
                <ToolChip key={name} kind={kind} name={name} onRemove={() => onRemove(name)} />
              ))}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

interface ToolChipGroupProps {
  kind: ChipKind;
  items: string[];
  onRemove(name: string): void;
  layout: "skills" | "connectors";
}

function ToolChipGroup({ kind, items, onRemove, layout }: ToolChipGroupProps) {
  const t = useT();
  const { hostRef, measureRef, visibleCount } = useVisibleChipCount(items);

  if (items.length === 0) {
    return null;
  }

  const hiddenCount = Math.max(0, items.length - visibleCount);
  const visibleItems = hiddenCount > 0 ? items.slice(0, visibleCount) : items;
  const overflowItems = hiddenCount > 0 ? items.slice(visibleCount) : [];

  return (
    <div className={`composer-tool-group composer-tool-group-${layout}`}>
      <div ref={measureRef} className="composer-tool-measure" aria-hidden>
        {items.map((name) => (
          <ToolChip key={name} kind={kind} name={name} measure />
        ))}
      </div>
      <div
        ref={hostRef}
        className={`composer-tool-chips composer-tool-chips-${layout}`}
        aria-label={kind === "skill" ? t("composer.skills.aria") : t("composer.connectors.aria")}
      >
        {visibleItems.map((name) => (
          <ToolChip key={name} kind={kind} name={name} onRemove={() => onRemove(name)} />
        ))}
        {hiddenCount > 0 ? (
          <ToolChipOverflow kind={kind} hiddenCount={hiddenCount} overflowItems={overflowItems} onRemove={onRemove} />
        ) : null}
      </div>
    </div>
  );
}

export function ComposerToolStrip({ skills, connectors, onRemoveSkill, onRemoveConnector, wrap = false }: Props) {
  const t = useT();
  if (skills.length === 0 && connectors.length === 0) return null;

  const hasSkills = skills.length > 0;
  const hasConnectors = connectors.length > 0;

  if (wrap) {
    return (
      <div id="composer-tool-strip" className="composer-tool-strip composer-tool-strip-wrap" aria-label={t("composer.tools.stripAria")}>
        {skills.map((name) => (
          <ToolChip key={`skill:${name}`} kind="skill" name={name} onRemove={() => onRemoveSkill(name)} />
        ))}
        {connectors.map((name) => (
          <ToolChip key={`mcp:${name}`} kind="mcp" name={name} onRemove={() => onRemoveConnector(name)} />
        ))}
      </div>
    );
  }

  return (
    <div className="composer-tool-strip" aria-label={t("composer.tools.stripAria")}>
      {hasSkills ? <ToolChipGroup kind="skill" items={skills} onRemove={onRemoveSkill} layout="skills" /> : null}
      {hasSkills && hasConnectors ? <span className="composer-tool-divider" aria-hidden /> : null}
      {hasConnectors ? (
        <ToolChipGroup kind="mcp" items={connectors} onRemove={onRemoveConnector} layout="connectors" />
      ) : null}
    </div>
  );
}

interface CountProps {
  skills: string[];
  connectors: string[];
  experts?: ComposerCountExpert[];
  disabled?: boolean;
  onRemoveSkill(name: string): void;
  onRemoveConnector(name: string): void;
  onRemoveExpert?(id: string): void;
  /** Full catalogs (enabled + available) enabling the searchable toggle menu. */
  catalogs?: Partial<Record<ChipKind, ComposerToolMenuItem[]>>;
  /** Toggle a catalog entry on/off; required for the searchable menu. */
  onToggle?(kind: ChipKind, id: string, next: boolean): void;
  /** Bottom entry of the searchable menu (manage / install more). */
  onManage?(kind: ChipKind): void;
}

export function positionCountMenu(anchor: HTMLElement, menu: HTMLElement) {
  const pad = 8;
  const anchorRect = anchor.getBoundingClientRect();
  const menuWidth = menu.offsetWidth;
  const menuHeight = menu.offsetHeight;

  let left = anchorRect.left;
  let top = anchorRect.top - menuHeight - 6;

  if (left + menuWidth > window.innerWidth - pad) {
    left = Math.max(pad, window.innerWidth - menuWidth - pad);
  }
  if (left < pad) left = pad;

  if (top < pad) {
    top = anchorRect.bottom + 6;
  }
  if (top + menuHeight > window.innerHeight - pad) {
    top = Math.max(pad, window.innerHeight - menuHeight - pad);
  }

  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function countHeadKey(kind: ChipKind): "composer.tools.skillHead" | "composer.tools.mcpHead" | "composer.tools.expertHead" {
  if (kind === "skill") return "composer.tools.skillHead";
  if (kind === "mcp") return "composer.tools.mcpHead";
  return "composer.tools.expertHead";
}

export function ComposerToolCounts({
  skills,
  connectors,
  experts = [],
  disabled,
  onRemoveSkill,
  onRemoveConnector,
  onRemoveExpert,
  catalogs,
  onToggle,
  onManage,
}: CountProps) {
  const t = useT();
  const [openKind, setOpenKind] = useState<ChipKind | null>(null);
  const skillRef = useRef<HTMLButtonElement>(null);
  const mcpRef = useRef<HTMLButtonElement>(null);
  const expertRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const items = openKind === "skill" ? skills : openKind === "mcp" ? connectors : [];
  const onRemove = openKind === "skill" ? onRemoveSkill : onRemoveConnector;
  const anchor =
    openKind === "skill" ? skillRef.current : openKind === "mcp" ? mcpRef.current : openKind === "expert" ? expertRef.current : null;
  const menuLen = openKind === "expert" ? experts.length : items.length;

  // Searchable menu keeps the panel usable with zero picks (catalog available).
  const catalog = openKind ? catalogs?.[openKind] : undefined;
  const searchable = Boolean(catalog && onToggle) && openKind !== null;
  const enabledIds =
    openKind === "expert" ? experts.map((expert) => expert.id) : openKind ? items : [];

  useEffect(() => {
    // Icons hide at zero picks (the "+" menu is the entry point), so the menu closes too.
    if (openKind === "skill" && skills.length === 0) setOpenKind(null);
    if (openKind === "mcp" && connectors.length === 0) setOpenKind(null);
    if (openKind === "expert" && experts.length === 0) setOpenKind(null);
  }, [openKind, skills.length, connectors.length, experts.length]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!openKind || !anchor || !menu) return;
    positionCountMenu(anchor, menu);
  }, [openKind, menuLen, anchor]);

  useEffect(() => {
    if (!openKind) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        skillRef.current?.contains(target) ||
        mcpRef.current?.contains(target) ||
        expertRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpenKind(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenKind(null);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [openKind]);

  if (skills.length === 0 && connectors.length === 0 && experts.length === 0 && !catalogs) return null;

  const toggle = (kind: ChipKind) => {
    setOpenKind((prev) => (prev === kind ? null : kind));
  };

  const clearOpen = () => {
    if (openKind === "expert") {
      for (const expert of experts) onRemoveExpert?.(expert.id);
    } else {
      for (const name of items) onRemove(name);
    }
    setOpenKind(null);
  };

  const skillOpen = openKind === "skill";
  const mcpOpen = openKind === "mcp";
  const expertOpen = openKind === "expert";
  const menuOpen = openKind !== null && (menuLen > 0 || searchable);

  return (
    <div className="composer-tool-counts" aria-label={t("composer.tools.stripAria")}>
      <button
        ref={expertRef}
        type="button"
        className={`composer-gicon expert${experts.length > 0 ? " has-items" : ""}${expertOpen ? " open" : ""}`}
        hidden={experts.length === 0}
        title={t("composer.tools.expertHead")}
        aria-label={`${t("composer.tools.expertCount", { n: experts.length })}. ${expertOpen ? t("composer.tools.toggleCollapse") : t("composer.tools.toggleExpand")}`}
        aria-expanded={expertOpen}
        aria-haspopup="menu"
        disabled={disabled}
        onClick={() => toggle("expert")}
      >
        <Icon name="users" size={16} />
        {experts.length > 0 ? <span className="composer-gicon-badge">{experts.length}</span> : null}
      </button>
      <button
        ref={skillRef}
        type="button"
        className={`composer-gicon skill${skills.length > 0 ? " has-items" : ""}${skillOpen ? " open" : ""}`}
        hidden={skills.length === 0}
        title={t("composer.tools.skillHead")}
        aria-label={`${t("composer.tools.skillCount", { n: skills.length })}. ${skillOpen ? t("composer.tools.toggleCollapse") : t("composer.tools.toggleExpand")}`}
        aria-expanded={skillOpen}
        aria-haspopup="menu"
        disabled={disabled}
        onClick={() => toggle("skill")}
      >
        <Icon name="skill" size={16} />
        {skills.length > 0 ? <span className="composer-gicon-badge">{skills.length}</span> : null}
      </button>
      <button
        ref={mcpRef}
        type="button"
        className={`composer-gicon mcp${connectors.length > 0 ? " has-items" : ""}${mcpOpen ? " open" : ""}`}
        hidden={connectors.length === 0}
        title={t("composer.tools.mcpHead")}
        aria-label={`${t("composer.tools.mcpCount", { n: connectors.length })}. ${mcpOpen ? t("composer.tools.toggleCollapse") : t("composer.tools.toggleExpand")}`}
        aria-expanded={mcpOpen}
        aria-haspopup="menu"
        disabled={disabled}
        onClick={() => toggle("mcp")}
      >
        <Icon name="plug" size={16} />
        {connectors.length > 0 ? <span className="composer-gicon-badge">{connectors.length}</span> : null}
      </button>
      {menuOpen && openKind
        ? createPortal(
            <div
              ref={menuRef}
              className={`composer-tool-overflow-menu composer-tool-overflow-menu-fixed${
                searchable ? " composer-tool-overflow-menu-searchable" : ""
              }`}
              role="menu"
              aria-label={t(countHeadKey(openKind))}
            >
              {searchable && catalog ? (
                <ComposerToolMenu
                  kind={openKind}
                  items={catalog}
                  enabledIds={enabledIds}
                  disabled={disabled}
                  onToggle={(id, next) => onToggle?.(openKind, id, next)}
                  onClear={clearOpen}
                  onFooterAction={onManage ? () => onManage(openKind) : undefined}
                />
              ) : (
                <>
                  <div className="composer-tool-overflow-head">
                    <span>{t(countHeadKey(openKind))}</span>
                    {openKind !== "expert" || onRemoveExpert ? (
                      <button type="button" className="composer-tool-overflow-clear" onClick={clearOpen}>
                        {t("composer.tools.clearOverflow")}
                      </button>
                    ) : null}
                  </div>
                  {openKind === "expert"
                    ? experts.map((expert) => (
                        <ToolChip
                          key={expert.id}
                          kind="expert"
                          name={expert.name}
                          chipId={expert.id}
                          onRemove={onRemoveExpert ? () => onRemoveExpert(expert.id) : undefined}
                        />
                      ))
                    : items.map((name) => (
                        <ToolChip key={name} kind={openKind} name={name} onRemove={() => onRemove(name)} />
                      ))}
                </>
              )}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
