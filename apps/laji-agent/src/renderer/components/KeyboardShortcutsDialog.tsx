// Help → Keyboard shortcuts: searchable list (Cursor-style).

import { useEffect, useMemo, useRef, useState } from "react";

import { fuzzyScore } from "../../shared/file-search";
import { useT } from "../i18n";
import {
  formatKeybindingDisplay,
  keybindingCategoryKey,
  listKeybindings,
  keybindingSearchHaystack,
  type KeybindingCategory,
  type KeybindingDef,
} from "../keyboard-shortcuts";

export interface KeyboardShortcutsDialogProps {
  devMode?: boolean;
  showOpenAgent?: boolean;
  onClose(): void;
}

const CATEGORY_ORDER: KeybindingCategory[] = ["general", "agent", "view", "developer"];

export function KeyboardShortcutsDialog({ devMode, showOpenAgent, onClose }: KeyboardShortcutsDialogProps) {
  const t = useT();
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const entries = useMemo(
    () => listKeybindings({ devMode, showOpenAgent }),
    [devMode, showOpenAgent],
  );

  const filtered = useMemo(() => {
    const q = query.trim();
    if (q === "") return entries;
    return entries
      .map((entry) => ({
        entry,
        score: fuzzyScore(q, keybindingSearchHaystack(t(entry.labelKey), entry.chord)),
      }))
      .filter((x): x is { entry: KeybindingDef; score: number } => x.score !== null)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.entry);
  }, [entries, query, t]);

  const grouped = useMemo(() => {
    const byCat = new Map<KeybindingCategory, KeybindingDef[]>();
    for (const entry of filtered) {
      const list = byCat.get(entry.category) ?? [];
      list.push(entry);
      byCat.set(entry.category, list);
    }
    return CATEGORY_ORDER.filter((c) => (byCat.get(c)?.length ?? 0) > 0).map((c) => ({
      category: c,
      items: byCat.get(c)!,
    }));
  }, [filtered]);

  return (
    <div className="nd-overlay nd-overlay-center" onMouseDown={onClose}>
      <div
        className="nd-dialog nd-keybindings-dialog"
        role="dialog"
        aria-labelledby="nd-keybindings-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="nd-keybindings-head">
          <button type="button" className="nd-keybindings-back" aria-label={t("common.cancel")} onClick={onClose}>
            ←
          </button>
          <input
            ref={inputRef}
            id="nd-keybindings-title"
            value={query}
            placeholder={t("help.keybindings.placeholder")}
            onChange={(e) => setQuery(e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </div>
        <div className="nd-keybindings-body">
          {grouped.length === 0 ? (
            <div className="nd-keybindings-empty">{t("help.keybindings.empty")}</div>
          ) : (
            <div className="nd-keybindings-grid">
              {grouped.map(({ category, items }) => (
                <section key={category} className="nd-keybindings-section">
                  <h3 className="nd-keybindings-section-title">{t(keybindingCategoryKey(category))}</h3>
                  <ul className="nd-keybindings-list">
                    {items.map((entry) => (
                      <li key={entry.id} className="nd-keybindings-row">
                        <span className="nd-keybindings-label">{t(entry.labelKey)}</span>
                        <span className="nd-keybindings-keys">{formatKeybindingDisplay(entry.chord)}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </div>
        <div className="nd-dialog-foot nd-keybindings-foot">{t("help.keybindings.footer")}</div>
      </div>
    </div>
  );
}
