// `@` file picker: queries the main process (ignore-aware walk + fuzzy ranking)
// and returns the chosen workspace-relative path. Keyboard driven; the caller
// feeds the result to the composer as a `PickedFile`.

import { useEffect, useMemo, useRef, useState } from "react";

import type { FileMatchDto } from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { FILE_PICKER_LIMIT } from "../constants";
import { useT } from "../i18n";

const DEBOUNCE_MS = 80;

export function FilePicker({ onPick, onClose }: { onPick(path: string): void; onClose(): void }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<FileMatchDto[]>([]);
  const [index, setIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      invoke("files:search", { query, limit: FILE_PICKER_LIMIT }).then(
        (res) => {
          if (cancelled) return;
          setMatches(res);
          setIndex(0);
          setError(null);
        },
        (e: unknown) => {
          if (!cancelled) setError(e instanceof Error ? e.message : String(e));
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query]);

  const items = useMemo(() => matches.map((m) => m.path), [matches]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setIndex((i) => Math.min(items.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIndex((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const path = items[index];
      if (path !== undefined) onPick(path);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div className="nd-overlay" onMouseDown={onClose}>
      <div className="nd-dialog" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          value={query}
          placeholder={t("picker.placeholder")}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          spellCheck={false}
        />
        <div className="nd-dialog-list">
          {error !== null ? (
            <div className="nd-dialog-section error-text">{error}</div>
          ) : items.length === 0 ? (
            <div className="nd-dialog-section">{t("picker.empty")}</div>
          ) : (
            items.map((path, i) => (
              <button key={path} className={`nd-dialog-item ${i === index ? "selected" : ""}`} onMouseEnter={() => setIndex(i)} onClick={() => onPick(path)}>
                <span className="primary">{basename(path)}</span>
                <span className="secondary">{dirname(path)}</span>
              </button>
            ))
          )}
        </div>
        <div className="nd-dialog-foot">{t("picker.hint")}</div>
      </div>
    </div>
  );
}

function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}
