import type { ReactNode } from "react";

import type { UiMode } from "@laji/client-core/shared/model";
import { modeKey } from "../format";
import { useT, type MessageKey } from "../i18n";
import { Icon } from "./Icon";

export interface ModeMeta {
  /** Theme colour for the mode: logo chip, name, check and hover tint all derive from it. */
  color: string;
  logo: ReactNode;
}

const stroke = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.4,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

/** Bare 16px line glyph: no chip, no fill, no ring. */
const GLYPH = 16;

/** One mode = one theme colour (--mc). Colours match the approved prototype.
 *  Primer-style semantic set: the four hues are spread evenly (0/45/140/215deg)
 *  and their L* values are aligned, so no mode colour jumps out of the menu. */
export const MODE_META: Partial<Record<UiMode, ModeMeta>> = {
  ask: {
    color: "#57606A",
    logo: (
      <svg width={GLYPH} height={GLYPH} viewBox="0 0 16 16" {...stroke}>
        <path d="M2.4 11V4.1c0-.94.76-1.7 1.7-1.7h7.8c.94 0 1.7.76 1.7 1.7v5.2c0 .94-.76 1.7-1.7 1.7H5.6l-3.2 2.2z" />
        <path d="M6.65 5.3c0-.75.6-1.35 1.35-1.35s1.35.6 1.35 1.35c0 .68-.5.95-.9 1.25-.35.25-.45.45-.45.85" />
        <circle cx="8" cy="8.95" r=".6" fill="currentColor" stroke="none" />
      </svg>
    ),
  },
  auto: {
    color: "#7c5cf0",
    logo: (
      <svg width={GLYPH} height={GLYPH} viewBox="0 0 16 16" {...stroke}>
        <path d="M6.6 10.2A1.35 1.35 0 0 0 5.3 8.85l-4.1-1.05a.33.33 0 0 1 0-.64L5.3 6.11A1.35 1.35 0 0 0 6.25 5.16L7.3 1.06a.33.33 0 0 1 .64 0l1.05 4.1a1.35 1.35 0 0 0 .95.95l4.1 1.05a.33.33 0 0 1 0 .64l-4.1 1.05a1.35 1.35 0 0 0-.95.95l-1.05 4.1a.33.33 0 0 1-.64 0z" />
        <path d="M13.2 8.4v1.6M14 9.2h-1.6" />
      </svg>
    ),
  },
  plan: {
    color: "#eab308",
    logo: (
      <svg width={GLYPH} height={GLYPH} viewBox="0 0 16 16" {...stroke}>
        <path d="M5.4 4h8.4M5.4 8h8.4M5.4 12h5.8" />
        <path d="m2 4 .8.8L4.4 3.2M2 8l.8.8L4.4 7.2M2 12l.8.8L4.4 11.2" />
      </svg>
    ),
  },
  debug: {
    color: "#9A6700",
    logo: (
      <svg width={GLYPH} height={GLYPH} viewBox="0 0 16 16" {...stroke}>
        <path d="M4.2 5.4 6.6 8l-2.4 2.6" />
        <path d="M8.4 10.6h3.6" />
      </svg>
    ),
  },
};

export function modeMeta(mode: UiMode): ModeMeta {
  return MODE_META[mode] ?? { color: "var(--nv-muted)", logo: null };
}

export function modeHintKey(mode: UiMode): MessageKey {
  switch (mode) {
    case "ask":
      return "mode.ask.hint";
    case "auto":
      return "mode.auto.hint";
    case "plan":
      return "mode.plan.hint";
    case "debug":
      return "mode.debug.hint";
    default:
      return "mode.readonly.hint";
  }
}

/** Menu order. `debug` stays a valid `UiMode` (existing sessions keep rendering it),
 *  but it is hidden from the picker for now. */
export const MODES: UiMode[] = ["ask", "auto", "plan"];

interface ModeMenuListProps {
  mode: UiMode;
  disabled?: boolean;
  onSelect(mode: UiMode): void;
}

/** Shared approval-mode menu rows (logo + name + hint + check). Used by the
 *  toolbar mode picker and the "+" menu flyout so both stay pixel-identical. */
export function ModeMenuList({ mode, disabled, onSelect }: ModeMenuListProps) {
  const t = useT();
  return (
    <>
      {MODES.map((m) => {
        const meta = modeMeta(m);
        const active = m === mode;
        return (
          <button
            key={m}
            type="button"
            role="option"
            aria-selected={active}
            disabled={disabled}
            className={`composer-mode-item${active ? " active" : ""}`}
            style={{ ["--mc" as string]: meta.color }}
            title={t(modeHintKey(m))}
            onClick={() => onSelect(m)}
          >
            <span className="composer-mode-logo" aria-hidden>
              {meta.logo}
            </span>
            <span className="composer-mode-item-text">
              <b>{t(modeKey(m))}</b>
              <span>{t(modeHintKey(m))}</span>
            </span>
            {active ? <Icon name="check" size={13} className="composer-mode-check" /> : null}
          </button>
        );
      })}
    </>
  );
}
