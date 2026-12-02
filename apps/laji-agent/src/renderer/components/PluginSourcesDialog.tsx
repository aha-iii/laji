// Plugin market sources manager — the source list behind 创意工坊.
//
// Layout follows the design comp: one wide sheet, one row per source (colour
// mark, name, health pill, URL), inline refresh / edit / delete / enable, and a
// "add index source" bar at the bottom. There is no save button — every edit
// writes sources.json immediately (the market reloads behind the sheet).

import { useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { OFFICIAL_SOURCE_KEY, sourceAbbr, sourceHue } from "../source-badge";
import type { PluginHubSource, PluginHubSourceStatus } from "../../shared/desktop-messages";
import { invoke } from "../bridge";
import { useT } from "../i18n";

interface Props {
  busy: boolean;
  /** Per-source load outcome from the last market refresh (health pill). */
  statuses: PluginHubSourceStatus[];
  onClose(): void;
  /** Called after every successful write with the effective source list. */
  onSaved(sources: PluginHubSource[]): void;
  /** Re-fetch every catalog; the statuses above refresh in place (per-row ⟳). */
  onRetry(): void;
  onNotify(kind: "info" | "error", message: string): void;
}

type Tone = "ok" | "warn" | "bad" | "idle";

/** `file:///C:/app/packs/pluginhub/index.json` reads better as `packs/pluginhub/index.json`. */
function displayUrl(url: string): string {
  const cut = url.indexOf("/packs/");
  if (url.startsWith("file:") && cut >= 0) return url.slice(cut + 1);
  return url;
}

export function PluginSourcesDialog({ busy, statuses, onClose, onSaved, onRetry, onNotify }: Props) {
  const t = useT();
  const [rows, setRows] = useState<PluginHubSource[]>([]);
  const [official, setOfficial] = useState<PluginHubSource | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [newUrl, setNewUrl] = useState("");
  /** Row being renamed / re-addressed in place; `index` is its slot in `rows`. */
  const [editing, setEditing] = useState<{ index: number; name: string; url: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void invoke("plugins:sourcesList", {})
      .then((res) => {
        setRows(res.sources.filter((s) => !s.builtin));
        setOfficial(res.sources.find((s) => s.builtin) ?? null);
      })
      .catch((e: unknown) => onNotify("error", e instanceof Error ? e.message : String(e)))
      .finally(() => setLoaded(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Write-through: no save button, every edit persists and reloads the market. */
  const persist = (next: PluginHubSource[]) => {
    setRows(next);
    setSaving(true);
    void invoke("plugins:sourcesSave", { sources: next })
      .then((res) => onSaved(res.sources))
      .catch((e: unknown) => onNotify("error", e instanceof Error ? e.message : String(e)))
      .finally(() => setSaving(false));
  };

  const addRow = () => {
    const name = newName.trim();
    const url = newUrl.trim();
    if (!name || !url) return;
    if (!/^https?:\/\//i.test(url) && !url.startsWith("file:")) {
      onNotify("error", t("workshop.sources.badUrl"));
      return;
    }
    if (rows.some((r) => r.url === url)) {
      onNotify("error", t("workshop.sources.duplicateUrl"));
      return;
    }
    // 内置源已经是同一个索引：再加一遍等于同一份 10MB 目录并发拉两次，
    // 而且只有手动这条会单独报错（内置那条带镜像回落），用户看到的是
    // 「官方已连接、我自己加的失败」这种无解的差异。
    if (official !== null && official.url === url) {
      onNotify("error", t("workshop.sources.duplicateOfficial"));
      return;
    }
    persist([...rows, { name, url, enabled: true }]);
    setAdding(false);
  };

  const busyAll = busy || saving;
  const canAdd = newName.trim() !== "" && newUrl.trim() !== "";

  /** Same validation as the add bar; only one slot is rewritten, order untouched. */
  const saveEdit = () => {
    if (editing === null) return;
    const name = editing.name.trim();
    const url = editing.url.trim();
    if (!name || !url) return;
    if (!/^https?:\/\//i.test(url) && !url.startsWith("file:")) {
      onNotify("error", t("workshop.sources.badUrl"));
      return;
    }
    if (rows.some((r, j) => j !== editing.index && r.url === url)) {
      onNotify("error", t("workshop.sources.duplicateUrl"));
      return;
    }
    if (official !== null && official.url === url) {
      onNotify("error", t("workshop.sources.duplicateOfficial"));
      return;
    }
    if (rows[editing.index]) {
      persist(rows.map((r, j) => (j === editing.index ? { ...r, name, url } : r)));
    }
    setEditing(null);
  };

  const pillOf = (status: PluginHubSourceStatus | null): { tone: Tone; text: string } => {
    if (!status) return { tone: "idle", text: t("workshop.sources.pillIdle") };
    if (status.fromCache) return { tone: "warn", text: t("workshop.sources.pillCached") };
    if (status.ok) return { tone: "ok", text: t("workshop.sources.pillOk") };
    return { tone: "bad", text: t("workshop.sources.pillFailed") };
  };

  /** One source row — the built-in source reuses it minus the editing controls. */
  const rowView = (opts: {
    /** Letters in the swatch; the built-in row borrows the filter panel's mark. */
    mark: string;
    name: string;
    url: string;
    enabled: boolean;
    builtin: boolean;
    status: PluginHubSourceStatus | null;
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
              placeholder={t("workshop.sources.namePlaceholder")}
              aria-label={t("workshop.sources.namePlaceholder")}
              autoFocus
              disabled={busyAll}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })}
              onKeyDown={onEditKeyDown}
            />
            <input
              className="nd-psrc-input url"
              value={editing.url}
              placeholder={t("workshop.sources.urlPlaceholder")}
              aria-label={t("workshop.sources.urlPlaceholder")}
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
              aria-label={t("workshop.sources.saveEdit")}
              title={t("workshop.sources.saveEdit")}
              onClick={saveEdit}
            >
              <Icon name="check" size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              disabled={busyAll}
              aria-label={t("common.cancel")}
              title={t("common.cancel")}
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
            {failed ? (status?.error ?? displayUrl(url)) : displayUrl(url)}
          </span>
        </span>
        <span className="nd-psrc-ops">
          <button
            type="button"
            className={`icon-btn nd-psrc-retry${busy ? " spin" : ""}`}
            disabled={busyAll || !enabled}
            aria-label={t("workshop.sources.retry")}
            title={t("workshop.sources.retry")}
            onClick={onRetry}
          >
            <Icon name="refresh" size={14} />
          </button>
          <button
            type="button"
            className={`icon-btn nd-psrc-pencil${builtin ? " slot" : ""}`}
            disabled={busyAll}
            aria-hidden={builtin || undefined}
            aria-label={t("workshop.sources.edit")}
            title={t("workshop.sources.edit")}
            onClick={builtin ? undefined : () => setEditing({ index, name, url })}
          >
            <Icon name="pencil" size={14} />
          </button>
          <button
            type="button"
            className={`icon-btn nd-psrc-del${builtin ? " slot" : ""}`}
            disabled={busyAll}
            aria-hidden={builtin || undefined}
            aria-label={t("workshop.sources.remove")}
            title={t("workshop.sources.remove")}
            onClick={builtin ? undefined : () => persist(rows.filter((_, j) => j !== index))}
          >
            <Icon name="trash" size={14} />
          </button>
          <label
            className={`nd-switch sm${enabled ? "" : " off"}${builtin ? " slot" : ""}`}
            aria-hidden={builtin || undefined}
            title={t("workshop.sources.enabled")}
          >
            <input
              type="checkbox"
              checked={enabled}
              disabled={busyAll}
              aria-label={t("workshop.sources.enabled")}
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
    // Closing is always allowed: a source fetch keeps running in main and lands in the
    // cache, so the sheet must never trap the user for the length of a network call.
    <div className="nd-overlay" onMouseDown={onClose}>
      <div className="nd-dialog nd-psrc" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-psrc-head">
          <h2 className="nd-psrc-title">{t("workshop.sources.title")}</h2>
          <button type="button" className="icon-btn" aria-label={t("common.cancel")} onClick={onClose}>
            <Icon name="x" size={15} />
          </button>
        </header>

        <div className="nd-psrc-list">
          {!loaded ? <p className="nd-psrc-empty">{t("settings.mcp.loading")}</p> : null}

          {loaded && official
            ? rowView({
                mark: OFFICIAL_SOURCE_KEY,
                name: t("workshop.sources.officialName"),
                url: official.url,
                enabled: true,
                builtin: true,
                status: statuses.find((s) => s.name === official.name) ?? null,
                index: 0,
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
                type="text"
                className="nd-psrc-input name"
                placeholder={t("workshop.sources.namePlaceholder")}
                value={newName}
                disabled={busyAll}
                autoFocus
                onChange={(e) => setNewName(e.target.value)}
              />
              <input
                type="text"
                className="nd-psrc-input url"
                placeholder={t("workshop.sources.urlPlaceholder")}
                value={newUrl}
                disabled={busyAll}
                onChange={(e) => setNewUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && canAdd) addRow();
                  if (e.key === "Escape") setAdding(false);
                }}
              />
              <button
                type="button"
                className="icon-btn nd-psrc-ok"
                disabled={busyAll || !canAdd}
                aria-label={t("workshop.sources.add")}
                title={t("workshop.sources.add")}
                onClick={addRow}
              >
                <Icon name="check" size={14} />
              </button>
              <button
                type="button"
                className="icon-btn"
                disabled={busyAll}
                aria-label={t("common.cancel")}
                title={t("common.cancel")}
                onClick={() => setAdding(false)}
              >
                <Icon name="x" size={14} />
              </button>
            </div>
          ) : (
            <button type="button" className="nd-psrc-add" disabled={busyAll} onClick={() => setAdding(true)}>
              <Icon name="plus" size={13} />
              {t("workshop.sources.addRemote")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
