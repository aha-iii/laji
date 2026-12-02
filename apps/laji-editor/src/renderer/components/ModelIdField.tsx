import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ProviderPreset, ProviderPresetId } from "../../shared/providers";
import { invoke } from "../bridge";
import { useT } from "../i18n";

/** Model ID: free text or pick from preset suggestions (custom combobox, not datalist). */
export function ModelIdField({
  presetId,
  preset,
  value,
  onChange,
  disabled,
  fieldClassName = "nd-add-model-field",
  variant = "add",
}: {
  presetId: ProviderPresetId;
  preset: ProviderPreset;
  value: string;
  onChange(next: string): void;
  disabled?: boolean;
  fieldClassName?: string;
  /** Edit: plain input; add: combobox with suggestions when available. */
  variant?: "add" | "edit";
}) {
  const t = useT();
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const suggestions = preset.suggestedModelIds;
  const hasSuggestions = suggestions.length > 0;

  const filtered = useMemo(() => {
    const q = value.trim().toLowerCase();
    return suggestions.filter((id) => !q || id.toLowerCase().includes(q));
  }, [suggestions, value]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  useEffect(() => {
    setOpen(false);
  }, [presetId]);

  const hint = (
    <p className="nd-add-model-hint">
      {variant === "edit" ? t("settings.model.id.hintEdit") : t("settings.model.id.hint")}
      {preset.docsUrl ? (
        <>
          {" "}
          <button
            type="button"
            className="nd-link-btn"
            disabled={disabled}
            onClick={() => void invoke("shell:openExternal", { url: preset.docsUrl! })}
          >
            {t("settings.model.id.docs")}
          </button>
        </>
      ) : null}
    </p>
  );

  return (
    <div className={fieldClassName}>
      <span>{t("settings.model.id")}</span>
      {variant === "edit" || !hasSuggestions ? (
        <>
          <input
            className="nd-input"
            value={value}
            disabled={disabled}
            placeholder={preset.defaultModelId || t("settings.model.id.placeholderCustom")}
            onChange={(e) => onChange(e.target.value)}
          />
          {hint}
        </>
      ) : (
        <>
          <div
            ref={rootRef}
            className={`model-combobox${open ? " is-open" : ""}`}
          >
            <div className="model-combobox-control">
              <input
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={value}
                disabled={disabled}
                placeholder={preset.defaultModelId || t("settings.model.id.placeholderCustom")}
                aria-expanded={open}
                aria-controls={panelId}
                aria-autocomplete="list"
                onChange={(e) => {
                  onChange(e.target.value);
                  if (!disabled) setOpen(true);
                }}
                onFocus={() => {
                  if (!disabled) setOpen(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setOpen(false);
                }}
              />
              <button
                type="button"
                className="model-combobox-chev"
                disabled={disabled}
                aria-label={t("settings.model.id.toggleSuggestions")}
                aria-expanded={open}
                onClick={() => {
                  if (disabled) return;
                  setOpen((v) => !v);
                }}
              >
                ▾
              </button>
            </div>
            {open && !disabled ? (
              <div className="model-combobox-panel" id={panelId} role="listbox">
                <div className="model-combobox-panel-head">{t("settings.model.id.suggestionsHead")}</div>
                <ul className="model-combobox-list">
                  {filtered.length === 0 ? (
                    <li className="model-combobox-empty">{t("settings.model.id.suggestionsNoMatch")}</li>
                  ) : (
                    filtered.map((id) => (
                      <li key={id}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={value.trim() === id}
                          className={value.trim() === id ? "is-active" : undefined}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            onChange(id);
                            setOpen(false);
                          }}
                        >
                          {id}
                        </button>
                      </li>
                    ))
                  )}
                </ul>
              </div>
            ) : null}
          </div>
          {hint}
        </>
      )}
    </div>
  );
}
