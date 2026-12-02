import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { UiMemoryPolicy } from "@laji/client-core/shared/run-policy";

import { useT } from "../i18n";
import { Icon } from "./Icon";

/** 「将注入」预览条目；`src` 为已翻译的来源短标签（摘要 / 确认 / 推断 / 全局）。 */
export interface MemoryPreviewEntry {
  src: string;
  text: string;
  /** 超长条目按两行截断（默认单行省略）。 */
  multi?: boolean;
}

interface Props {
  value: UiMemoryPolicy;
  /** 本次将注入的条数；未知（null/undefined）不显示角标。 */
  count?: number | null;
  /** 预览条目（调用方负责截到最多 3 条）。 */
  preview?: MemoryPreviewEntry[];
  /** 汇总行文案，如「还有 37 条（含 4 条全局记忆）」；缺省不显示。 */
  moreText?: string;
  /** 菜单头右侧的工作区名；缺省不显示。 */
  scopeName?: string;
  disabled?: boolean;
  onChange(policy: UiMemoryPolicy): void;
  /** 底部「在设置里管理记忆」入口；缺省隐藏该行。 */
  onOpenSettings?(): void;
}

const POLICIES: readonly UiMemoryPolicy[] = ["inherit", "write_only", "off"];

/**
 * 工具栏记忆档位（第四枚 gicon，常驻）：thought 思考气泡图标 + 注入条数角标。
 * 菜单 = 三档（图标 + 短说明）+ 将注入预览（来源列 + 正文）+ 设置入口，
 * 外壳与沙箱 / 模型下拉同构（picker-menu）。daemon proto 落地前档位仅会话层生效。
 */
export function ComposerMemoryToggle({
  value,
  count,
  preview = [],
  moreText,
  scopeName,
  disabled,
  onChange,
  onOpenSettings,
}: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);

  const close = useCallback(() => setOpen(false), []);

  // Fixed-position menu anchored above the trigger (same layout pass as ComposerPicker).
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    const layout = () => {
      const tr = trigger.getBoundingClientRect();
      const gap = 4;
      const margin = 8;
      menu.style.position = "fixed";
      menu.style.bottom = "auto";
      menu.style.minWidth = "252px";
      menu.style.maxWidth = `${Math.min(280, window.innerWidth - margin * 2)}px`;

      const menuHeight = menu.offsetHeight;
      const availUp = tr.top - gap - margin;
      const availDown = window.innerHeight - tr.bottom - gap - margin;
      const openUp = availUp >= Math.min(menuHeight, 160) || availUp >= availDown;
      menu.style.maxHeight = `${Math.max(120, Math.min(420, openUp ? availUp : availDown))}px`;
      let top = openUp ? tr.top - gap - menu.offsetHeight : tr.bottom + gap;
      if (top < margin) top = margin;
      menu.style.top = `${top}px`;

      let left = tr.left;
      const menuWidth = menu.offsetWidth;
      if (left + menuWidth > window.innerWidth - margin) {
        left = Math.max(margin, window.innerWidth - margin - menuWidth);
      }
      menu.style.left = `${left}px`;
    };

    layout();
    window.addEventListener("resize", layout);
    window.addEventListener("scroll", layout, true);
    return () => {
      window.removeEventListener("resize", layout);
      window.removeEventListener("scroll", layout, true);
    };
  }, [open, preview.length, moreText, value]);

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

  const pick = (policy: UiMemoryPolicy) => {
    onChange(policy);
    close();
  };

  const row = (policy: UiMemoryPolicy) => {
    const meta =
      policy === "inherit"
        ? { icon: "eye" as const, label: t("composer.memory.inherit.label"), hint: t("composer.memory.inherit.hint") }
        : policy === "write_only"
          ? {
              icon: "pencil" as const,
              label: t("composer.memory.writeOnly.label"),
              hint: t("composer.memory.writeOnly.hint"),
            }
          : { icon: "ban" as const, label: t("composer.memory.off.label"), hint: t("composer.memory.off.hint") };
    const active = policy === value;
    return (
      <li role="presentation" key={policy}>
        <button
          type="button"
          role="menuitemradio"
          aria-checked={active}
          className={`picker-item${active ? " active" : ""}`}
          onClick={() => pick(policy)}
        >
          <span className="mem-ico">
            <Icon name={meta.icon} size={14} />
          </span>
          <span className="picker-menu-text">
            <span className="picker-item-label">{meta.label}</span>
            <span className="picker-menu-hint">{meta.hint}</span>
          </span>
          {active ? <Icon name="check" size={12} className="picker-check" /> : null}
        </button>
      </li>
    );
  };

  const showPreview = count != null && count > 0 && value !== "off";

  return (
    <div className={`composer-picker composer-memory${open ? " open" : ""}`} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`composer-gicon memory${value === "off" ? " is-off" : ""}${open ? " open" : ""}`}
        title={t("composer.memory.title")}
        aria-label={t("composer.memory.aria")}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="thought" size={16} />
        {showPreview && count ? (
          <span className="composer-gicon-badge">{count > 99 ? "99+" : count}</span>
        ) : null}
      </button>
      {open ? (
        <ul className="picker-menu picker-menu-fixed composer-memory-menu" role="menu" ref={menuRef}>
          <li className="composer-memory-menu-head" role="presentation">
            <span>{t("composer.memory.menuHead")}</span>
            {scopeName ? <span className="mem-scope">{scopeName}</span> : null}
          </li>
          {POLICIES.map(row)}
          {showPreview ? (
            <>
              <li className="picker-menu-divider" role="presentation" aria-hidden="true" />
              <li className="picker-menu-section mem-preview-head" role="presentation">
                <span>{t("composer.memory.previewHead")}</span>
                <span className="mem-count">
                  {t("composer.memory.previewCount", { n: count ?? 0 })}
                </span>
              </li>
              {preview.map((entry, i) => (
                <li
                  key={i}
                  className={`mem-entry${entry.multi ? " mem-entry--multi" : ""}`}
                  role="presentation"
                  title={entry.text}
                >
                  <span className="mem-src">{entry.src}</span>
                  <span className={`mem-txt${entry.multi ? " mem-txt--clamp" : ""}`}>{entry.text}</span>
                </li>
              ))}
              {moreText ? <li className="mem-more" role="presentation">{moreText}</li> : null}
            </>
          ) : null}
          {onOpenSettings ? (
            <li role="presentation">
              <button
                type="button"
                className="picker-item picker-item-config"
                onClick={() => {
                  close();
                  onOpenSettings();
                }}
              >
                <Icon name="settings" size={12} className="picker-item-config-icon" />
                <span className="picker-item-label">{t("composer.memory.manage")}</span>
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}
