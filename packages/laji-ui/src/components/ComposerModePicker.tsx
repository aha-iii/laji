import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";

import type { UiMode } from "@laji/client-core/shared/model";
import { modeKey } from "../format";
import { useT } from "../i18n";
import { useAdaptiveToolbarLabel } from "../hooks/use-adaptive-toolbar-label";
import { ModeMenuList, modeMeta } from "./mode-meta";
import { positionCountMenu } from "./ComposerToolStrip";

interface Props {
  mode: UiMode;
  disabled?: boolean;
  onChange(mode: UiMode): void;
}

/** Approval-mode selector: coloured logo + current mode name + caret, menu opens upward. */
export function ComposerModePicker({ mode, disabled, onChange }: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const nameRef = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Adaptive: full mode name when it fits, logo-only when the toolbar overflows.
  const nameCollapsed = useAdaptiveToolbarLabel({
    rootRef: btnRef,
    labelRef: nameRef,
    enabled: true,
    label: mode,
  });

  useLayoutEffect(() => {
    if (open && btnRef.current && menuRef.current) positionCountMenu(btnRef.current, menuRef.current);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return;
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

  const current = modeMeta(mode);
  const style = { ["--mc" as string]: current.color } as CSSProperties;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`composer-mode-pick${open ? " open" : ""}`}
        style={style}
        title={t("composer.mode.aria")}
        aria-label={`${t("composer.mode.aria")}: ${t(modeKey(mode))}`}
        aria-expanded={open}
        aria-haspopup="menu"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="composer-mode-logo" aria-hidden>
          {current.logo}
        </span>
        <span ref={nameRef} className={`composer-mode-name${nameCollapsed ? " is-collapsed" : ""}`}>
          {t(modeKey(mode))}
        </span>
        <span className="caret" aria-hidden />
      </button>
      {open
        ? createPortal(
            <div ref={menuRef} className="composer-mode-menu" role="listbox" aria-label={t("composer.mode.aria")}>
              <ModeMenuList
                mode={mode}
                onSelect={(m) => {
                  onChange(m);
                  setOpen(false);
                }}
              />
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
