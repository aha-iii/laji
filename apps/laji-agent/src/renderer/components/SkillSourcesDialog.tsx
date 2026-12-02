// SkillHub sources manager — the source list behind 技能市场.
//
// Deliberately the same sheet as 创意工坊's market sources (same rows, same
// inline ⟳ / ✎ / 🗑 / switch, same "add source" bar): one source model, one
// way to edit it. There is no save button — every edit writes sources
// immediately, and the market reloads behind the sheet. Order = merge
// priority, so each row additionally carries the ▲▼ slot the plugin sheet
// has no use for.

import { useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import type { SkillHubSource, SkillHubSourceStatus } from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import { sourceAbbr, sourceHue } from "../source-badge";

interface Props {
  busy: boolean;
  /** Per-source load outcome from the last market refresh (health pill). */
  statuses: SkillHubSourceStatus[];
  onClose(): void;
  /** Called after every successful write with the effective source list. */
  onSaved(sources: SkillHubSource[]): void;
  /** Re-fetch every catalog; the statuses above refresh in place (per-row ⟳). */
  onRetry(): void;
  onNotify(kind: "info" | "error", message: string): void;
}

type Tone = "ok" | "warn" | "bad" | "idle";

export function SkillSourcesDialog({ busy, statuses, onClose, onSaved, onRetry, onNotify }: Props) {
  const t = useT();
  const [rows, setRows] = useState<SkillHubSource[]>([]);
  const [official, setOfficial] = useState<SkillHubSource | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [newUrl, setNewUrl] = useState("");
  /** Row being renamed / re-addressed in place; `index` is its slot in `rows`. */
  const [editing, setEditing] = useState<{ index: number; name: string; url: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void invoke("skills:sourcesList", {})
      .then((res) => {
        setRows(res.sources.filter((s) => !s.builtin));
        setOfficial(res.sources.find((s) => s.builtin) ?? null);
      })
      .catch((e: unknown) => onNotify("error", e instanceof Error ? e.message : String(e)))
      .finally(() => setLoaded(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Write-through: no save button, every edit persists and reloads the market. */
  const persist = (next: SkillHubSource[]) => {
    setRows(next);
    setSaving(true);
    void invoke("skills:sourcesSave", { sources: next })
      .then((res) => onSaved(res.sources))
      .catch((e: unknown) => onNotify("error", e instanceof Error ? e.message : String(e)))
      .finally(() => setSaving(false));
  };

  const validate = (name: string, url: string, skipIndex: number | null): boolean => {
    if (!name || !url) return false;
    if (!/^https?:\/\//i.test(url)) {
      onNotify("error", t("skills.sources.badUrl"));
      return false;
    }
    if (rows.some((r, j) => j !== skipIndex && r.url === url)) {
      onNotify("error", t("skills.sources.duplicateUrl"));
      return false;
    }
    return true;
  };

  const addRow = () => {
    const name = newName.trim();
    const url = newUrl.trim();
    if (!validate(name, url, null)) return;
    persist([...rows, { name, url, enabled: true }]);
    setAdding(false);
  };

  /** Same validation as the add bar; only one slot is rewritten, order untouched. */
  const saveEdit = () => {
    if (editing === null) return;
    const name = editing.name.trim();
    const url = editing.url.trim();
    if (!validate(name, url, editing.index)) return;
    if (rows[editing.index]) {
      persist(rows.map((r, j) => (j === editing.index ? { ...r, name, url } : r)));
    }
    setEditing(null);
  };

  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= rows.length) return;
    const next = [...rows];
    const [row] = next.splice(index, 1);
    next.splice(target, 0, row!);
    persist(next);
  };

  const busyAll = busy || saving;

  const pillOf = (status: SkillHubSourceStatus | null): { tone: Tone; text: string } => {
    if (!status) return { tone: "idle", text: t("skills.sources.pillIdle") };
    const count = String(status.skillCount);
    if (status.fromCache) return { tone: "warn", text: t("skills.sources.pillCached", { count }) };
    if (status.ok) return { tone: "ok", text: t("skills.sources.pillOk", { count }) };
    return { tone: "bad", text: t("skills.sources.pillFailed") };
  };

  /** One source row — the built-in source reuses it minus the editing controls. */
  const rowView = (opts: {
    /** Letters in the swatch; the built-in row borrows the filter panel's mark. */
    mark: string;
    name: string;
    url: string;
    enabled: boolean;
    builtin: boolean;
    status: SkillHubSourceStatus | null;
    index: number;
  }) => {
    const { mark, name, url, enabled, builtin, status, index } = opts;
    const pill = pillOf(status);
    const failed = Boolean(status && !status.ok && !status.fromCache);
    if (!builtin && editing !== null && editing.index === index) {
      const canSaveEdit = editing.name.trim() !== "" && editing.url.trim() !== "";
      const onEditKeyDown = (e: { key: string }) => {
        if (e.key === "Enter") saveEdit();
        if (e.key === "Escape") setEditing(null);
      };
      return (
        <div key={`edit-${index}`} className="nd-psrc-row editing">
          <span className="nd-psrc-badge" style={{ ["--src-h" as string]: `${sourceHue(mark)}` }} aria-hidden>
            {sourceAbbr(mark)}
          </span>
          <span className="nd-psrc-edit">
            <input
              className="nd-psrc-input name"
              value={editing.name}
              placeholder={t("skills.sources.namePlaceholder")}
              aria-label={t("skills.sources.namePlaceholder")}
              autoFocus
              disabled={busyAll}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })}
              onKeyDown={onEditKeyDown}
            />
            <input
              className="nd-psrc-input url"
              value={editing.url}
              placeholder={t("skills.sources.urlPlaceholder")}
              aria-label={t("skills.sources.urlPlaceholder")}
              disabled={busyAll}
              onChange={(e) => setEditing({ ...editing, url: e.target.value })}
              onKeyDown={onEditKeyDown}
            />
          </span>
          <span className="nd-psrc-ops">
            <button
              type="button"
              className="icon-btn nd-psrc-ok"
              disabled={busyAll || !canSaveEdit}
              aria-label={t("skills.sources.saveEdit")}
              title={t("skills.sources.saveEdit")}
              onClick={saveEdit}
            >
              <Icon name="check" size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              disabled={busyAll}
              aria-label={t("skills.editor.cancel")}
              title={t("skills.editor.cancel")}
              onClick={() => setEditing(null)}
            >
              <Icon name="x" size={14} />
            </button>
          </span>
        </div>
      );
    }
    return (
      <div key={builtin ? "__official" : `${url}-${index}`} className={`nd-psrc-row${enabled ? "" : " off"}`}>
        <span className="nd-psrc-badge" style={{ ["--src-h" as string]: `${sourceHue(mark)}` }} aria-hidden>
          {sourceAbbr(mark)}
        </span>
        <span className="nd-psrc-main">
          <span className="nd-psrc-nameline">
            <span className="nd-psrc-label" title={name}>
              {name}
            </span>
            <span className={`nd-psrc-pill ${pill.tone}`}>{pill.text}</span>
          </span>
          <span className={`nd-psrc-url${failed ? " bad" : ""}`} title={failed ? (status?.error ?? url) : url}>
            {failed ? (status?.error ?? url) : url}
          </span>
        </span>
        <span className="nd-psrc-ops">
          <span className={`nd-psrc-move${builtin ? " slot" : ""}`} aria-hidden={builtin || undefined}>
            <button
              type="button"
              disabled={busyAll || builtin || index === 0}
              aria-label={t("skills.sources.moveUp")}
              title={t("skills.sources.moveUp")}
              onClick={() => move(index, -1)}
            >
              <Icon name="chevron" size={10} />
            </button>
            <button
              type="button"
              disabled={busyAll || builtin || index === rows.length - 1}
              aria-label={t("skills.sources.moveDown")}
              title={t("skills.sources.moveDown")}
              onClick={() => move(index, 1)}
            >
              <Icon name="chevron" size={10} />
            </button>
          </span>
          <button
            type="button"
            className={`icon-btn nd-psrc-retry${busy ? " spin" : ""}`}
            disabled={busyAll || !enabled}
            aria-label={t("skills.sources.retry")}
            title={t("skills.sources.retry")}
            onClick={onRetry}
          >
            <Icon name="refresh" size={14} />
          </button>
          <button
            type="button"
            className={`icon-btn nd-psrc-pencil${builtin ? " slot" : ""}`}
            disabled={busyAll}
            aria-hidden={builtin || undefined}
            aria-label={t("skills.sources.edit")}
            title={t("skills.sources.edit")}
            onClick={builtin ? undefined : () => setEditing({ index, name, url })}
          >
            <Icon name="pencil" size={14} />
          </button>
          <button
            type="button"
            className={`icon-btn nd-psrc-del${builtin ? " slot" : ""}`}
            disabled={busyAll}
            aria-hidden={builtin || undefined}
            aria-label={t("skills.sources.remove")}
            title={t("skills.sources.remove")}
            onClick={builtin ? undefined : () => persist(rows.filter((_, j) => j !== index))}
          >
            <Icon name="trash" size={14} />
          </button>
          <label
            className={`nd-switch sm${enabled ? "" : " off"}${builtin ? " slot" : ""}`}
            aria-hidden={builtin || undefined}
            title={t("skills.sources.enabled")}
          >
            <input
              type="checkbox"
              checked={enabled}
              disabled={busyAll}
              aria-label={t("skills.sources.enabled")}
              onChange={(e) =>
                persist(rows.map((r, j) => (j === index ? { ...r, enabled: e.target.checked } : r)))
              }
            />
            <span className="nd-switch-track" />
          </label>
        </span>
      </div>
    );
  };

  return (
    // Closing is always allowed: a source fetch keeps running in main and lands in
    // the cache, so the sheet must never trap the user for the length of a fetch.
    <div className="nd-overlay" onMouseDown={onClose}>
      <div className="nd-dialog nd-psrc" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-psrc-head">
          <div className="nd-psrc-headtext">
            <h2 className="nd-psrc-title">{t("skills.sources.title")}</h2>
            <p className="nd-psrc-sub">{t("skills.sources.hint")}</p>
          </div>
          <button type="button" className="icon-btn" aria-label={t("skills.editor.cancel")} onClick={onClose}>
            <Icon name="x" size={15} />
          </button>
        </header>

        <div className="nd-psrc-list">
          {!loaded ? <p className="nd-psrc-empty">{t("settings.mcp.loading")}</p> : null}

          {loaded && official
            ? rowView({
                mark: t("skills.sources.official"),
                name: t("skills.sources.official"),
                url: official.url,
                enabled: true,
                builtin: true,
                status: statuses.find((s) => s.name === official.name) ?? null,
                index: -1,
              })
            : null}

          {rows.map((row, i) =>
            rowView({
              mark: row.name,
              name: row.name,
              url: row.url,
              enabled: row.enabled,
              builtin: false,
              status: statuses.find((s) => s.name === row.name) ?? null,
              index: i,
            }),
          )}

          {adding ? (
            <div className="nd-psrc-addform">
              <input
                className="nd-psrc-input name"
                placeholder={t("skills.sources.namePlaceholder")}
                aria-label={t("skills.sources.namePlaceholder")}
                value={newName}
                disabled={busyAll}
                autoFocus
                onChange={(e) => setNewName(e.target.value)}
              />
              <input
                className="nd-psrc-input url"
                placeholder={t("skills.sources.urlPlaceholder")}
                aria-label={t("skills.sources.urlPlaceholder")}
                value={newUrl}
                disabled={busyAll}
                onChange={(e) => setNewUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") addRow();
                  if (e.key === "Escape") setAdding(false);
                }}
              />
              <span className="nd-psrc-ops">
                <button
                  type="button"
                  className="icon-btn nd-psrc-ok"
                  disabled={busyAll || newName.trim() === "" || newUrl.trim() === ""}
                  aria-label={t("skills.sources.add")}
                  title={t("skills.sources.add")}
                  onClick={addRow}
                >
                  <Icon name="check" size={14} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  disabled={busyAll}
                  aria-label={t("skills.editor.cancel")}
                  title={t("skills.editor.cancel")}
                  onClick={() => setAdding(false)}
                >
                  <Icon name="x" size={14} />
                </button>
              </span>
            </div>
          ) : (
            <button
              type="button"
              className="nd-psrc-add"
              disabled={busyAll}
              onClick={() => {
                setNewName("");
                setNewUrl("");
                setAdding(true);
              }}
            >
              <Icon name="plus" size={13} />
              {t("skills.market.srcAdd")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
