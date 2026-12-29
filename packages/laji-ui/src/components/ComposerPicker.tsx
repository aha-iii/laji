import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";

import type { ModelInfo } from "@laji/client-core/shared/model-info";
import type { ModelPickerSource, ModelVendorId } from "@laji/client-core/shared/model";

import { useT } from "../i18n";
import { useAdaptiveToolbarLabel } from "../hooks/use-adaptive-toolbar-label";
import { Icon } from "./Icon";
import { ModelVendorLogo } from "./ModelVendorLogo";

export interface PickerOption {
  id: string;
  label: string;
  hint?: string;
  pickerSource?: ModelPickerSource;
  vendorId?: ModelVendorId;
  /** Provider name as shown in Settings; the group header prefers it over `vendorId`. */
  vendorLabel?: string;
  /** Capability flag from the daemon catalog; drives the card's reasoning row. */
  supportsReasoning?: boolean;
  /** Product info (positioning / multiplier / context window / promo / price). */
  info?: ModelInfo;
}

/** Fallback group titles for options that carry no `vendorLabel` (built-in daemon rows). */
const VENDOR_NAMES: Record<ModelVendorId, string> = {
  auto: "Auto",
  deepseek: "DeepSeek",
  groq: "Groq",
  openai: "OpenAI",
  anthropic: "Anthropic",
  ollama: "Ollama",
  xai: "xAI",
  moonshot: "Moonshot",
  zhipu: "智谱",
  gemini: "Gemini",
  qwen: "通义千问",
  custom: "自定义",
};

interface Props {
  value: string;
  options: PickerOption[];
  onChange(id: string): void;
  disabled?: boolean;
  ariaLabel: string;
  /** Shown on the trigger when nothing matches `value`. */
  fallbackLabel?: string;
  /** Model picker: vendor logos + custom yellow labels. */
  variant?: "default" | "model";
  /** Second line in the menu (sandbox scope hints). */
  showOptionHints?: boolean;
  /** Replace the mode dot with a named icon on the trigger (sandbox = shield). */
  leadIcon?: "shield";
  /**
   * Adaptive trigger label: show the full label when there is room; when the
   * toolbar is squeezed, let it ellipsize first, then collapse to logo-only
   * (label hidden) once the remaining text space drops below a readable minimum.
   */
  adaptiveLabel?: boolean;
  /**
   * Model picker: custom models are grouped into their own section at the bottom
   * (prototype `docs/prototypes/model-picker-custom.html`). When set, the section
   * gains a "configure custom models" entry that hands off to the model settings.
   */
  onManageModels?: () => void;
  /** Per-model thinking effort (Anthropic-style budget tokens; 0 = follow global), keyed by option id. */
  efforts?: Record<string, number>;
  /** Called when the user picks a thinking-effort level in the detail card's submenu. */
  onEffortChange?(modelId: string, budget: number): void;
  /** Per-model context window (tokens; 0 = follow profile config), keyed by option id. */
  contexts?: Record<string, number>;
  /** Called when the user picks a context-window tier in the detail card's submenu. */
  onContextChange?(modelId: string, tokens: number): void;
  /**
   * Global thinking level (budget tokens) applied to every model that has no per-model
   * override. Rendered as the model menu's bottom row; absent = no global row.
   */
  globalEffort?: number;
  /** Called when the user picks a global thinking level in the menu's bottom row. */
  onGlobalEffortChange?(budget: number): void;
  /**
   * 菜单底部附加内容（沙箱档位用它放「可写目录」区）。渲染在选项列表之后、菜单内部，
   * 与选项共用同一层框与滚动；不参与键盘高亮与 hover 信息卡。
   */
  footer?: ReactNode;
}

/** Default thinking effort when the user has not picked one: always an explicit level —
 * "follow provider default" was ruled out (the row must never read 跟随默认). */
const DEFAULT_EFFORT_BUDGET = 1024;

/**
 * Thinking levels shown in the submenus and on the slider.
 *
 * Budgets are Anthropic extended-thinking tokens, so the extra two levels cost nothing on
 * that side; the OpenAI-compatible wire folds them into low/high/max (`effort_for_budget`),
 * which is why 16384 and 32768 share the `max` wire value there.
 * Existing `deep` keeps its 16384 budget so stored settings keep their meaning.
 */
type EffortLevelKey = "fast" | "std" | "high" | "deep" | "max";

const EFFORT_LEVELS = [
  { budget: 1024, key: "fast" },
  { budget: 4096, key: "std" },
  { budget: 8192, key: "high" },
  { budget: 16384, key: "deep" },
  { budget: 32768, key: "max" },
] as const satisfies readonly { budget: number; key: EffortLevelKey }[];

const EFFORT_LABEL_KEYS = {
  fast: "composer.model.effort.fast",
  std: "composer.model.effort.std",
  high: "composer.model.effort.high",
  deep: "composer.model.effort.deep",
  max: "composer.model.effort.max",
} as const;

const EFFORT_DESC_KEYS = {
  fast: "composer.model.effort.fastDesc",
  std: "composer.model.effort.stdDesc",
  high: "composer.model.effort.highDesc",
  deep: "composer.model.effort.deepDesc",
  max: "composer.model.effort.maxDesc",
} as const;

/** Slider stop offsets (%), one per level — the knob snaps to these, never in between. */
const EFFORT_STOPS = [8, 29, 50, 71, 92] as const;

/** Fill gradient per level: cool blue at the cheap end, violet at the expensive end. */
const EFFORT_GRADIENTS = [
  ["#3b6bf5", "#5b8bff"],
  ["#4f6ef2", "#6f8bff"],
  ["#6d54f0", "#8b5cf6"],
  ["#7c3aed", "#a855f7"],
  ["#9333ea", "#e879f9"],
] as const;

/** Ignition palette: the top stop turns red only once boost is fired. */
const BURN_GRADIENT = ["#ef4444", "#fb923c"] as const;

/** Budget tokens → level key (unknown budgets read as the fastest level, matching the daemon). */
const effortLevelKey = (budget: number): EffortLevelKey =>
  EFFORT_LEVELS.find((l) => l.budget === budget)?.key ?? "fast";

/** Level icon: fast = bolt, standard = sliders, deep = sparkle. Inherits `currentColor`. */
function EffortLevelIcon({ level }: { level: EffortLevelKey }) {
  if (level === "std") {
    return (
      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
        <path d="M2.6 5.6h10.8M2.6 10.4h10.8" />
        <circle cx="5.8" cy="5.6" r="1.75" fill="currentColor" stroke="none" />
        <circle cx="10.2" cy="10.4" r="1.75" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (level === "high") {
    return (
      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3.9 7.4 8 3.4l4.1 4M3.9 12.2 8 8.2l4.1 4" />
      </svg>
    );
  }
  if (level === "max") {
    return (
      <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">
        <path d="M8.4 1.3c.3 1.9.9 2.9 1.9 4 1.4 1.5 2.4 2.9 2.4 4.9a4.7 4.7 0 1 1-9.4 0c0-1.6.7-2.9 1.7-4.1.7-.9 1.1-1.6 1.1-2.6 1.1.5 1.9 1.4 2.1 2.9.4-.9.5-1.9.2-3.1z" />
      </svg>
    );
  }
  if (level === "deep") {
    return (
      <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">
        <path d="M8 1.4c.36 2.45 1.65 3.74 4.1 4.1-2.45.36-3.74 1.65-4.1 4.1-.36-2.45-1.65-3.74-4.1-4.1C6.35 5.14 7.64 3.85 8 1.4z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">
      <path d="M9.3 1.3 3.6 8.8c-.25.33-.02.8.39.8h3.05l-1.05 5.1c-.1.5.53.78.87.4l5.7-7.5c.25-.33.02-.8-.39-.8H9.12l1.06-5.1c.1-.5-.53-.78-.88-.4z" />
    </svg>
  );
}

/**
 * Thinking-strength slider shown in the model menu's compact panel: five stops, a glow that
 * intensifies with the level and embers once the top level is on. Pure presentational — the
 * surrounding picker still owns the stored budget.
 */
function EffortSlider({
  value,
  burning,
  onChange,
}: {
  value: number;
  /** Ignited on the top stop only: red fill, faster particles and rising embers. */
  burning: boolean;
  onChange(budget: number): void;
}) {
  const t = useT();
  const index = Math.max(0, EFFORT_LEVELS.findIndex((level) => level.budget === value));
  const topIndex = EFFORT_LEVELS.length - 1;
  const atTop = index === topIndex;
  /** The top stop stays violet; only the ignition swaps in the ember palette. */
  const [from, to] = burning ? BURN_GRADIENT : (EFFORT_GRADIENTS[index] ?? EFFORT_GRADIENTS[0]);
  const stop = EFFORT_STOPS[index] ?? EFFORT_STOPS[0];
  const [dragging, setDragging] = useState(false);
  /** Particles and sweep speed up with the level, so a higher budget visibly works harder. */
  const speed = {
    "--pt-dur": `${burning ? 0.85 : 3.6 - index * 0.6}s`,
    "--sweep-dur": `${burning ? 1 : 5 - index * 0.8}s`,
  } as CSSProperties;
  const shell = `picker-slider${atTop ? " is-top" : ""}${burning ? " is-burning" : ""}${dragging ? " is-dragging" : ""}`;
  return (
    <div className={shell} style={speed}>
      <div className="picker-slider-track">
        <div className="picker-slider-fill" style={{ width: `${stop}%`, background: `linear-gradient(90deg, ${from}, ${to})` }}>
          {Array.from({ length: 8 }, (_, i) => (
            <span
              key={i}
              className="picker-slider-pt"
              style={{
                width: `${2 + (i % 3)}px`,
                height: `${2 + (i % 3)}px`,
                top: `${34 + ((i * 17) % 32)}%`,
                animationDelay: `${i * 0.33}s`,
              }}
            />
          ))}
        </div>
        <div className="picker-slider-embers" aria-hidden="true">
          {Array.from({ length: 5 }, (_, i) => (
            <span key={i} className="picker-slider-ember" style={{ left: `${18 + i * 16}%`, animationDelay: `${i * 0.26}s` }} />
          ))}
        </div>
        <div className="picker-slider-knob" style={{ left: `${stop}%` }} />
        {}
        <input
          type="range"
          className="picker-slider-range"
          min={0}
          max={EFFORT_LEVELS.length - 1}
          step={1}
          value={index}
          aria-label={t("composer.model.info.reasoning")}
          aria-valuetext={t(EFFORT_LABEL_KEYS[(EFFORT_LEVELS[index] ?? EFFORT_LEVELS[0]).key])}
          onChange={(e) => onChange((EFFORT_LEVELS[Number(e.target.value)] ?? EFFORT_LEVELS[0]).budget)}
          onPointerDown={() => setDragging(true)}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
        />
      </div>
    </div>
  );
}

/** Standard context-window tiers (tokens) offered below the model's real window. */
const CTX_TIERS: ReadonlyArray<{ tokens: number; label: string }> = [
  { tokens: 32 * 1024, label: "32K" },
  { tokens: 64 * 1024, label: "64K" },
  { tokens: 128 * 1024, label: "128K" },
  { tokens: 256 * 1024, label: "256K" },
  { tokens: 512 * 1024, label: "512K" },
  { tokens: 1024 * 1024, label: "1M" },
];

/** Parse an info-table window label ("128K" / "1M" / "200K") into tokens; 0 = unknown. */
function contextWindowTokens(contextWindow: string | undefined): number {
  const m = /^(\d+(?:\.\d+)?)\s*(K|M)$/i.exec(contextWindow?.trim() ?? "");
  if (!m) return 0;
  const n = Number(m[1]);
  return Math.round(m[2]?.toUpperCase() === "M" ? n * 1024 * 1024 : n * 1024);
}

export function ComposerPicker({
  value,
  options,
  onChange,
  disabled,
  ariaLabel,
  fallbackLabel = "—",
  variant = "default",
  showOptionHints = false,
  footer,
  onManageModels,
  efforts,
  onEffortChange,
  contexts,
  onContextChange,
  globalEffort,
  onGlobalEffortChange,
  leadIcon,
  adaptiveLabel = false,
}: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  /** Compact panel first: current model + thinking slider, full list only when asked for. */
  const [listExpanded, setListExpanded] = useState(false);
  /** The boost pill only exists on the top stop, where it toggles ignition. */
  const [boostStage, setBoostStage] = useState<0 | 1 | 2>(0);
  const [hoverId, setHoverId] = useState<string | null>(null);
  /** Which hovered row's detail card currently shows the effort submenu. */
  const [effortOpenFor, setEffortOpenFor] = useState<string | null>(null);
  /** Which hovered row's detail card currently shows the context-window submenu. */
  const [ctxOpenFor, setCtxOpenFor] = useState<string | null>(null);
  /** Whether the model menu's bottom "thinking level" row shows its global submenu. */
  const [globalMenuOpen, setGlobalMenuOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const globalRowRef = useRef<HTMLLIElement>(null);
  const globalMenuRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const selected = options.find((o) => o.id === value);
  const selectionLabel = selected?.label ?? fallbackLabel;
  // 触发位同时给出厂商与模型：`kimi-k2` 这类同名模型在多家伙上都存在，只写模型名分不清。
  const label = selected?.vendorLabel?.trim()
    ? `${selected.vendorLabel.trim()} · ${selectionLabel}`
    : selectionLabel;
  /** The logo already names the vendor, so the toolbar keeps only the model id; `label` stays for tooltips. */
  const shortLabel = selectionLabel.split("/").pop()?.split("·").pop()?.trim() || selectionLabel;
  const modelPicker = variant === "model";

  // Hover card (prototype `docs/prototypes/composer-model-picker-details.html`): rows carry the
  // multiplier + promo tag, hovering a row pops the detail card next to the menu. The card is
  // interactive (effort submenu), so leaving the row only schedules a delayed clear — moving
  // into the card cancels it.
  const hoverClearTimer = useRef<number | null>(null);
  const scheduleHoverClear = useCallback(() => {
    if (hoverClearTimer.current !== null) window.clearTimeout(hoverClearTimer.current);
    hoverClearTimer.current = window.setTimeout(() => {
      setHoverId(null);
      setEffortOpenFor(null);
      setCtxOpenFor(null);
    }, 220);
  }, []);
  const cancelHoverClear = useCallback(() => {
    if (hoverClearTimer.current !== null) {
      window.clearTimeout(hoverClearTimer.current);
      hoverClearTimer.current = null;
    }
  }, []);

  const hoverOption = modelPicker && hoverId ? (options.find((o) => o.id === hoverId) ?? null) : null;

  /** Global thinking level: the menu's bottom row, inherited by models without an override. */
  const effectiveGlobalEffort = globalEffort ?? DEFAULT_EFFORT_BUDGET;
  const showGlobalRow = modelPicker && Boolean(onGlobalEffortChange);
  /** Open state starts on the compact card (model + slider) and swaps to the list on a name click. */
  const compactPanel = showGlobalRow;
  const maxEffortBudget = Math.max(...EFFORT_LEVELS.map((level) => level.budget));
  /** The pill shows up only once the handle sits on the last stop. */
  const atTopEffort = effectiveGlobalEffort >= maxEffortBudget;
  const burning = boostStage === 2 && atTopEffort;
  /** The trigger prints the live level next to the model name. */
  const effortName = t(EFFORT_LABEL_KEYS[effortLevelKey(effectiveGlobalEffort)]);
  /** Level pill wears the live stop's gradient so the header hints at the current intensity. */
  const effortIndex = Math.max(0, EFFORT_LEVELS.findIndex((level) => level.budget === effectiveGlobalEffort));
  const [levelFrom, levelTo] = burning ? BURN_GRADIENT : (EFFORT_GRADIENTS[effortIndex] ?? EFFORT_GRADIENTS[0]);
  const levelVars = { "--level-from": levelFrom, "--level-to": levelTo } as CSSProperties;
  // 只有一行可点、菜单里也没有别的入口时才退化成纯文本：新装环境只暴露 auto，但菜单里的
  // 「思考强度」和「配置自定义模型」不走菜单就够不着，所以模型选择器要保持可打开。
  const singleOption = options.length <= 1 && (!modelPicker || (!showGlobalRow && !onManageModels));

  const placeCard = useCallback(() => {
    const menu = menuRef.current;
    const card = cardRef.current;
    if (!menu || !card) return;
    const margin = 8;
    // 详情卡贴住菜单（用户裁定：不要间隔），仅保留视口边距保护
    const gap = 0;
    const mr = menu.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    const row = menu.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(hoverId ?? "")}"]`);
    const rr = row?.getBoundingClientRect();
    const anchorTop = rr ? rr.top - 10 : mr.top;
    const top = Math.min(Math.max(margin, anchorTop), window.innerHeight - cr.height - margin);
    // Prefer the left of the menu (reference layout); flip to the right when there is no room.
    let left = mr.left - cr.width - gap;
    if (left < margin) left = Math.min(window.innerWidth - margin - cr.width, mr.right + gap);
    card.style.top = `${Math.round(top)}px`;
    card.style.left = `${Math.round(Math.max(margin, left))}px`;
  }, [hoverId]);

  const placeGlobalMenu = useCallback(() => {
    const row = globalRowRef.current;
    const menuEl = globalMenuRef.current;
    if (!row || !menuEl) return;
    const margin = 8;
    const rr = row.getBoundingClientRect();
    const w = menuEl.offsetWidth;
    const h = menuEl.offsetHeight;
    // Reference layout: the submenu opens beside the row (right first, flipping left on overflow).
    let left = rr.right + 4;
    if (left + w > window.innerWidth - margin) left = Math.max(margin, rr.left - w - 4);
    let top = rr.top;
    if (top + h > window.innerHeight - margin) top = Math.max(margin, window.innerHeight - margin - h);
    menuEl.style.left = `${Math.round(left)}px`;
    menuEl.style.top = `${Math.round(top)}px`;
  }, []);

  const lead = (o: PickerOption | undefined) => {
    if (leadIcon === "shield") return <Icon name="shield" size={13} className="picker-lead-icon" />;
    if (modelPicker && o?.vendorId) return <ModelVendorLogo vendor={o.vendorId} />;
    return <span className="picker-mode-dot" aria-hidden="true" />;
  };

  const labelClass = (o: PickerOption | undefined) => {
    const base = modelPicker ? "picker-label" : "picker-label";
    return o?.pickerSource === "custom" ? `${base} is-custom` : base;
  };

  // Group all model options by vendorId for provider-based display
  const providerGroups = useMemo(() => {
    if (!modelPicker) return null;
    const groups = new Map<string, PickerOption[]>();
    for (const o of options) {
      if (o.pickerSource === "routing") continue; // Skip "auto" entry
      // 41 家目录厂商只有 12 个 logo 桶：优先用设置页里的真实厂商名分组，否则同桶全挤一起。
      const vendor = o.vendorLabel?.trim() || VENDOR_NAMES[o.vendorId ?? "custom"];
      const list = groups.get(vendor);
      if (list) list.push(o);
      else groups.set(vendor, [o]);
    }
    return groups;
  }, [modelPicker, options]);

  // Auto 不参与厂商分组：它是路由开关而不是某个厂商的模型，单独占菜单顶上一行。
  const autoOption = modelPicker ? options.find((o) => o.pickerSource === "routing") ?? null : null;

  // Track which provider groups are expanded. Default collapsed: the menu opens with every
  // vendor group folded so the list stays short, regardless of which model is selected.
  const [expandedProviders, setExpandedProviders] = useState<Set<string>>(() => new Set());

  // Lock menu position when expanding/collapsing to prevent layout shift
  const [menuLocked, setMenuLocked] = useState(false);

  const toggleProvider = useCallback((vendor: string) => {
    setMenuLocked(true);
    setExpandedProviders((prev) => {
      const next = new Set(prev);
      if (next.has(vendor)) next.delete(vendor);
      else next.add(vendor);
      return next;
    });
    // Unlock after layout settles
    requestAnimationFrame(() => setMenuLocked(false));
  }, []);

  // Custom (user-added) models are pulled out of their arrival order and pinned to
  // the bottom section, so the built-in list keeps a stable, catalog-driven order.
  const customModels = modelPicker ? options.filter((o) => o.pickerSource === "custom") : [];
  // Auto 单独置顶（见 autoOption），其余内置/目录行对用户隐藏（user call: only Auto + custom models show）；
  // Settings → Model 仍列全部。
  const standardOptions = modelPicker
    ? options.filter(
        (o) => o.pickerSource !== "custom" && o.pickerSource !== "builtin" && o.pickerSource !== "routing",
      )
    : options;
  const showCustomSection = modelPicker && (customModels.length > 0 || Boolean(onManageModels));

  const close = useCallback(() => {
    setOpen(false);
    setHoverId(null);
    setEffortOpenFor(null);
    setCtxOpenFor(null);
    setGlobalMenuOpen(false);
    // Every open starts on the compact card again, never on the expanded list.
    setListExpanded(false);
    setBoostStage(0);
    cancelHoverClear();
  }, [cancelHoverClear]);

  // Adaptive label: full text when it fits, logo-only when the toolbar overflows.
  const labelCollapsed = useAdaptiveToolbarLabel({
    rootRef,
    labelRef,
    enabled: adaptiveLabel,
    label: showGlobalRow ? `${shortLabel} ${effortName}` : shortLabel,
  });

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    let prevTriggerTop: number | null = null;
    let prevTriggerLeft: number | null = null;

    const layout = (force = false) => {
      const tr = trigger.getBoundingClientRect();
      // Every inner scroller reaches this through the capture-phase listener below; when the
      // trigger itself has not moved, rewriting the fixed layers only makes them step around.
      if (!force && prevTriggerTop === tr.top && prevTriggerLeft === tr.left) return;
      prevTriggerTop = tr.top;
      prevTriggerLeft = tr.left;
      const gap = 4;
      const margin = 8;
      menu.style.position = "fixed";
      menu.style.bottom = "auto";
      // `.composer-toolbar-send .picker-menu` 的 right: 0 必须清掉：fixed + width:auto 时，
      // left 与 right 同时生效会把宽度算成「视口 - left」，于是「按宽度算 left、按 left 得新宽度」
      // 互相喂数 —— 每次重排都窄 8px 地往左挪一截（实测 1057 → 1049 → 1041，右边缘始终贴死窗口右边）。
      menu.style.right = "auto";
      menu.style.minWidth = `${Math.max(tr.width, showOptionHints ? 260 : tr.width)}px`;
      menu.style.maxWidth = `${Math.min(320, window.innerWidth - margin * 2)}px`;

      const menuHeight = menu.offsetHeight;
      const availUp = tr.top - gap - margin;
      const availDown = window.innerHeight - tr.bottom - gap - margin;
      const openUp = availUp >= Math.min(menuHeight, 160) || availUp >= availDown;
      // Clamp menu inside the viewport along the open direction so it can scroll itself.
      menu.style.maxHeight = `${Math.max(120, Math.min(420, openUp ? availUp : availDown))}px`;
      let top = openUp ? tr.top - gap - menu.offsetHeight : tr.bottom + gap;
      if (top < margin) top = margin;
      menu.style.top = `${top}px`;

      // Lock left position during expand/collapse to prevent layout shift
      if (!menuLocked) {
        let left = tr.left;
        const menuWidth = menu.offsetWidth;
        if (left + menuWidth > window.innerWidth - margin) {
          left = Math.max(margin, window.innerWidth - margin - menuWidth);
        }
        menu.style.left = `${left}px`;
      }
      placeCard();
      placeGlobalMenu();
    };

    layout();
    // Fixed-position menu is a DOM descendant of the page's scroll containers: when the
    // list itself cannot scroll (short list) or hits an edge, wheel would chain-scroll
    // the page behind the menu. Block it at both boundaries.
    const onWheel = (e: WheelEvent) => {
      const el = e.currentTarget as HTMLElement;
      if (el.scrollHeight <= el.clientHeight) {
        e.preventDefault();
        return;
      }
      if ((e.deltaY < 0 && el.scrollTop <= 0) || (e.deltaY > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight)) {
        e.preventDefault();
      }
    };
    menu.addEventListener("wheel", onWheel, { passive: false });
    const onScroll = () => layout();
    const onResize = () => layout(true);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      menu.removeEventListener("wheel", onWheel);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, options, showOptionHints, value, placeCard, placeGlobalMenu, globalMenuOpen, menuLocked]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  const pick = (id: string) => {
    onChange(id);
    close();
  };

  const renderRow = (o: PickerOption) => {
    return (
      <li
        key={o.id}
        role="option"
        aria-selected={o.id === value}
        data-row-id={o.id}
        onMouseEnter={() => {
          cancelHoverClear();
          setHoverId(o.id);
          setEffortOpenFor(null);
          setCtxOpenFor(null);
        }}
        onMouseLeave={scheduleHoverClear}
      >
        <button
          type="button"
          className={`picker-item${o.id === value ? " active" : ""}`}
          title={o.hint}
          onClick={() => pick(o.id)}
        >
          {modelPicker && o.vendorId ? <ModelVendorLogo vendor={o.vendorId} /> : null}
          {showOptionHints && o.hint ? (
            <span className="picker-menu-text">
              <span className="picker-item-label">{o.label}</span>
              <span className="picker-menu-hint">{o.hint}</span>
            </span>
          ) : (
            <span className={o.pickerSource === "custom" ? "picker-item-label is-custom" : "picker-item-label"}>
              {o.label}
            </span>
          )}
          {o.id === value ? <Icon name="check" size={12} className="picker-check" /> : null}
        </button>
      </li>
    );
  };

  const renderInfoCard = (o: PickerOption, info: ModelInfo) => {
    const rows: Array<{ label: string; value: string; mono?: boolean }> = [];
    const effortMenuOpen = effortOpenFor === o.id;
    const ctxMenuOpen = ctxOpenFor === o.id;
    // Effective level: a per-model override wins, otherwise the global default applies.
    const hasOverride = (efforts?.[o.id] ?? 0) > 0;
    const currentBudget = hasOverride ? (efforts?.[o.id] as number) : effectiveGlobalEffort;
    const currentCtx = contexts?.[o.id] ?? 0;
    // Capability comes from the daemon catalog / profile; only declared models get the row.
    const showEffortRow = o.supportsReasoning === true && Boolean(onEffortChange);
    const effortLabel = (budget: number) => t(EFFORT_LABEL_KEYS[effortLevelKey(budget)]);
    // Context tiers are only offered strictly below the model's real window: picking a
    // smaller window triggers compaction earlier (cost control); inflating it is not allowed.
    const realCtx = contextWindowTokens(info.contextWindow);
    const ctxTiers = realCtx > 0 ? CTX_TIERS.filter((tier) => tier.tokens < realCtx) : [];
    const showCtxRow = Boolean(onContextChange) && ctxTiers.length > 0;
    const ctxLabel = (tokens: number) =>
      tokens === 0 ? t("composer.model.ctx.follow") : (CTX_TIERS.find((tier) => tier.tokens === tokens)?.label ?? "");
    return (
      <div
        className="picker-info-card"
        ref={cardRef}
        role="tooltip"
        onMouseEnter={cancelHoverClear}
        onMouseLeave={scheduleHoverClear}
      >
        <div className="picker-info-head">
          {o.vendorId ? <ModelVendorLogo vendor={o.vendorId} /> : null}
          <span className="picker-info-title">{o.label}</span>
        </div>
        {info.desc ? <p className="picker-info-desc">{info.desc}</p> : null}
        <div className="picker-info-kv">
          {rows.map((r) => (
            <div className="picker-info-row" key={r.label}>
              <span>{r.label}</span>
              <b className={r.mono ? "picker-info-mono" : undefined}>{r.value}</b>
            </div>
          ))}
          {showCtxRow ? (
            <div className="picker-effort-anchor">
              <button
                type="button"
                className={`picker-info-row picker-info-row-action${ctxMenuOpen ? " is-open" : ""}`}
                aria-expanded={ctxMenuOpen}
                onClick={() => {
                  setCtxOpenFor((cur) => (cur === o.id ? null : o.id));
                  setEffortOpenFor(null);
                }}
              >
                <span>{t("composer.model.info.ctx")}</span>
                <b className="picker-info-row-value">
                  {currentCtx === 0 ? info.contextWindow : ctxLabel(currentCtx)}
                  <Icon name="chevron" size={10} className="picker-info-row-chev" />
                </b>
              </button>
              {ctxMenuOpen ? (
                <div className="picker-effort-menu" role="menu" aria-label={t("composer.model.info.ctx")}>
                  {ctxTiers.map((tier) => (
                    <button
                      key={tier.tokens}
                      type="button"
                      role="menuitemradio"
                      aria-checked={currentCtx === tier.tokens}
                      className={`picker-effort-item${currentCtx === tier.tokens ? " active" : ""}`}
                      onClick={() => {
                        onContextChange?.(o.id, tier.tokens);
                        setCtxOpenFor(null);
                      }}
                    >
                      <span>{tier.label}</span>
                      {currentCtx === tier.tokens ? (
                        <Icon name="check" size={12} className="picker-effort-check" />
                      ) : null}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : info.contextWindow ? (
            <div className="picker-info-row">
              <span>{t("composer.model.info.ctx")}</span>
              <b>{info.contextWindow}</b>
            </div>
          ) : null}
          {showEffortRow ? (
            <div className="picker-effort-anchor">
              <button
                type="button"
                className={`picker-info-row picker-info-row-action${effortMenuOpen ? " is-open" : ""}`}
                aria-expanded={effortMenuOpen}
                onClick={() => {
                  setEffortOpenFor((cur) => (cur === o.id ? null : o.id));
                  setCtxOpenFor(null);
                }}
              >
                <span>{t("composer.model.info.reasoning")}</span>
                <b className="picker-info-row-value">
                  {effortLabel(currentBudget)}
                  <Icon name="chevron" size={10} className="picker-info-row-chev" />
                </b>
              </button>
              {effortMenuOpen ? (
                <div className="picker-effort-menu" role="menu" aria-label={t("composer.model.info.reasoning")}>
                  {EFFORT_LEVELS.map((level) => (
                    <button
                      key={level.key}
                      type="button"
                      role="menuitemradio"
                      // The single always-checked row is the level actually in effect, so the
                      // submenu agrees with the row label instead of showing nothing selected.
                      aria-checked={currentBudget === level.budget}
                      className={`picker-effort-item${currentBudget === level.budget ? " active" : ""}`}
                      onClick={() => {
                        onEffortChange?.(o.id, level.budget);
                        setEffortOpenFor(null);
                      }}
                    >
                      <span className="picker-effort-icon">
                        <EffortLevelIcon level={level.key} />
                      </span>
                      <span className="picker-effort-text">
                        <span className="picker-effort-label">{t(EFFORT_LABEL_KEYS[level.key])}</span>
                        <span className="picker-effort-desc">{t(EFFORT_DESC_KEYS[level.key])}</span>
                      </span>
                      {currentBudget === level.budget ? (
                        <Icon name="check" size={12} className="picker-effort-check" />
                      ) : null}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        {info?.prompt?.window ? <div className="picker-info-window">{info.prompt.window}</div> : null}
      </div>
    );
  };

  const triggerTitle = selected?.hint ? `${label} · ${selected.hint}` : label;

  if (singleOption) {
    return (
      <div className="composer-picker composer-picker-static" ref={rootRef}>
        <span className="picker-trigger picker-trigger-static" aria-label={ariaLabel} title={triggerTitle}>
          {lead(selected)}
          <span ref={labelRef} className={`${labelClass(selected)}${labelCollapsed ? " is-collapsed" : ""}`}>
            {shortLabel}
          </span>
          {showGlobalRow ? <span className="picker-trigger-level">{effortName}</span> : null}
        </span>
      </div>
    );
  }

  return (
    <div className={`composer-picker${open ? " open" : ""}`} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="picker-trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        title={triggerTitle}
        disabled={disabled}
        onClick={() => {
          // 打开总是回到紧凑卡：上次展开的模型列表/子弹菜单不能跟着带回来
          //（close() 会重置，但 toggle 打开不走 close，之前只重置 listExpanded 导致卡丢失）。
          if (!open) {
            setListExpanded(false);
            setGlobalMenuOpen(false);
            setHoverId(null);
            setEffortOpenFor(null);
            setCtxOpenFor(null);
            setBoostStage(0);
          }
          setOpen((v) => !v);
        }}
      >
        {lead(selected)}
        <span ref={labelRef} className={`${labelClass(selected)}${labelCollapsed ? " is-collapsed" : ""}`}>
          {shortLabel}
        </span>
        {showGlobalRow ? <span className="picker-trigger-level">{effortName}</span> : null}
        <Icon name="chevron" size={11} className="picker-chev" />
      </button>
      {open ? (
        <ul className="picker-menu picker-menu-fixed" id={listId} role="listbox" aria-label={ariaLabel} ref={menuRef}>
          {compactPanel && !listExpanded ? (
            <li className="picker-compact" role="presentation" style={levelVars}>
              <div className="picker-compact-head">
                <button
                  type="button"
                  className="picker-compact-main"
                  aria-expanded={listExpanded}
                  onClick={() => {
                    setListExpanded((v) => !v);
                    setHoverId(null);
                  }}
                >
                  {selected?.vendorId ? <ModelVendorLogo vendor={selected.vendorId} /> : null}
                  <span className="picker-compact-name" title={label}>
                    {shortLabel}
                  </span>
                  <span className="picker-compact-level">
                    {t(EFFORT_LABEL_KEYS[effortLevelKey(effectiveGlobalEffort)])}
                  </span>
                  <Icon
                    name="chevron"
                    size={10}
                    className={`picker-compact-chev${listExpanded ? " is-open" : ""}`}
                  />
                </button>
                {atTopEffort ? (
                  <button
                    type="button"
                    className="picker-boost"
                    aria-pressed={burning}
                    aria-label={t("composer.model.compact.boostHint")}
                    data-stage={burning ? 2 : 0}
                    title={t("composer.model.compact.boostHint")}
                    onClick={() => setBoostStage((prev) => (prev === 2 ? 0 : 2))}
                  >
                    <span className="picker-boost-fire" aria-hidden="true">
                      🔥
                    </span>
                  </button>
                ) : null}
              </div>
              <EffortSlider
                value={effectiveGlobalEffort}
                burning={burning}
                onChange={(budget) => {
                  setBoostStage(0);
                  onGlobalEffortChange?.(budget);
                }}
              />
            </li>
          ) : null}
          {!compactPanel || listExpanded ? (
            <>
          {/* Provider-grouped model list */}
          {providerGroups ? (
            <>
              {autoOption ? renderRow(autoOption) : null}
              {autoOption && providerGroups.size > 0 ? (
                <li className="picker-menu-divider" role="presentation" aria-hidden="true" />
              ) : null}
              {Array.from(providerGroups.entries()).map(([vendor, models]) => {
                const isExpanded = expandedProviders.has(vendor);
                return (
                  <li key={vendor} className="picker-provider-group" role="presentation">
                    <button
                      type="button"
                      className="picker-provider-header"
                      onClick={() => toggleProvider(vendor)}
                      aria-expanded={isExpanded}
                    >
                      <ModelVendorLogo vendor={models[0]?.vendorId ?? "custom"} />
                      <span className="picker-provider-name">{vendor}</span>
                      <span className="picker-provider-count">{models.length}</span>
                      <Icon name="chevron" size={10} className={`picker-provider-chev${isExpanded ? " is-expanded" : ""}`} />
                    </button>
                    {isExpanded ? (
                      <ul className="picker-provider-models" role="group">
                        {models.map(renderRow)}
                      </ul>
                    ) : null}
                  </li>
                );
              })}
            </>
          ) : (
            <>
              {standardOptions.map(renderRow)}
              {showCustomSection ? (
                <>
                  <li className="picker-menu-divider" role="presentation" aria-hidden="true" />
                  <li className="picker-menu-section" role="presentation">
                    <span className="picker-menu-section-title">{t("composer.model.customSection")}</span>
                    <span className="picker-menu-section-count">
                      {t("composer.model.customCount", { n: customModels.length })}
                    </span>
                  </li>
                </>
              ) : null}
              {customModels.map(renderRow)}
              {showCustomSection && customModels.length === 0 ? (
                <li className="picker-menu-empty" role="presentation">
                  {t("composer.model.customEmpty")}
                </li>
              ) : null}
            </>
          )}
            </>
          ) : null}
          {showGlobalRow && !compactPanel ? (
            <>
              <li className="picker-menu-divider" role="presentation" aria-hidden="true" />
              <li className="picker-global-effort" ref={globalRowRef} role="presentation">
                <button
                  type="button"
                  className={`picker-item picker-global-effort-btn${globalMenuOpen ? " is-open" : ""}`}
                  aria-haspopup="menu"
                  aria-expanded={globalMenuOpen}
                  onClick={() => {
                    setGlobalMenuOpen((v) => !v);
                    setHoverId(null);
                    setEffortOpenFor(null);
                    setCtxOpenFor(null);
                  }}
                >
                  <span className="picker-effort-icon">
                    <EffortLevelIcon level={effortLevelKey(effectiveGlobalEffort)} />
                  </span>
                  <span className="picker-item-label">{t("composer.model.info.reasoning")}</span>
                  <span className="picker-global-effort-value">
                    {t(EFFORT_LABEL_KEYS[effortLevelKey(effectiveGlobalEffort)])}
                    <Icon name="chevron" size={10} className="picker-info-row-chev" />
                  </span>
                </button>
              </li>
            </>
          ) : null}
          {(!compactPanel || listExpanded) && modelPicker && onManageModels ? (
            <li role="presentation">
              <button
                type="button"
                className="picker-item picker-item-config"
                onClick={() => {
                  close();
                  onManageModels();
                }}
              >
                <Icon name="pencil" size={12} className="picker-item-config-icon" />
                <span className="picker-item-label">{t("composer.model.manage")}</span>
              </button>
            </li>
          ) : null}
          {footer ? (
            <li className="picker-menu-footer" role="presentation">
              {footer}
            </li>
          ) : null}
        </ul>
      ) : null}
      {open && showGlobalRow && globalMenuOpen ? (
        <div
          className="picker-effort-menu picker-effort-menu-fixed"
          role="menu"
          ref={globalMenuRef}
          aria-label={t("composer.model.info.reasoning")}
        >
          {EFFORT_LEVELS.map((level) => (
            <button
              key={level.key}
              type="button"
              role="menuitemradio"
              aria-checked={effortLevelKey(effectiveGlobalEffort) === level.key}
              className={`picker-effort-item${effortLevelKey(effectiveGlobalEffort) === level.key ? " active" : ""}`}
              onClick={() => {
                onGlobalEffortChange?.(level.budget);
                setGlobalMenuOpen(false);
              }}
            >
              <span className="picker-effort-icon">
                <EffortLevelIcon level={level.key} />
              </span>
              <span className="picker-effort-text">
                <span className="picker-effort-label">{t(EFFORT_LABEL_KEYS[level.key])}</span>
                <span className="picker-effort-desc">{t(EFFORT_DESC_KEYS[level.key])}</span>
              </span>
              {effortLevelKey(effectiveGlobalEffort) === level.key ? (
                <Icon name="check" size={12} className="picker-effort-check" />
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
      {open && hoverOption && hoverOption.info ? renderInfoCard(hoverOption, hoverOption.info) : null}
    </div>
  );
}
