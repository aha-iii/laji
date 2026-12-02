// Lightweight context menu anchored at viewport coordinates (space / task rows).

import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { Icon, type IconName } from "@nerve-ext/webview/components/Icon";

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: IconName;
  /** Hover hint — e.g. why a squash item is disabled ("Ctrl-click two commits"). */
  title?: string;
  disabled?: boolean;
  danger?: boolean;
  onClick(): void;
}

interface Props {
  x: number;
  y: number;
  items: ContextMenuItem[];
  /** `tty` = 终端皮肤风格（磷光边框、等宽、hover ❯ 前缀），配色见 terminal.css。 */
  variant?: "default" | "tty";
  onClose(): void;
}

export function ContextMenu({ x, y, items, variant = "default", onClose }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      if (rootRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const id = window.setTimeout(() => {
      document.addEventListener("click", onOutside, true);
    }, 0);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      clearTimeout(id);
      document.removeEventListener("click", onOutside, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    let left = x;
    let top = y;
    if (left + rect.width > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - rect.width - pad);
    if (top + rect.height > window.innerHeight - pad) top = Math.max(pad, window.innerHeight - rect.height - pad);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }, [x, y, items.length]);

  const activate = (item: ContextMenuItem) => {
    if (item.disabled) return;
    onClose();
    item.onClick();
  };

  return createPortal(
    <div className="nd-context-menu-layer" role="presentation">
      <div
        ref={rootRef}
        className={`nd-context-menu nd-context-menu-icons${variant === "tty" ? " tty-ctx" : ""}`}
        role="menu"
        style={{ left: x, top: y }}
      >
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            className={`nd-context-menu-item${item.danger ? " danger" : ""}`}
            title={item.title}
            disabled={item.disabled}
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              activate(item);
            }}
          >
            {item.icon ? (
              <span className="nd-context-menu-item-icon" aria-hidden>
                <Icon name={item.icon} size={15} />
              </span>
            ) : (
              <span className="nd-context-menu-item-icon" aria-hidden />
            )}
            <span className="nd-context-menu-item-label">{item.label}</span>
          </button>
        ))}
      </div>
    </div>,
    document.body,
  );
}
