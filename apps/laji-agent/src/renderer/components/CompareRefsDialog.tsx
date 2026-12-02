// IDEA's branch-menu "Compare with '<current>'": the commits that exist on only
// one of the two sides, listed side by side. Read-only — comparing never touches
// the work tree, so this is safe to open from both the Git tree and the topbar
// branch picker (they share this dialog and the same `git:compareRefs` channel).
import { useEffect, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import type { GitCommitEntryView, GitCompareView } from "../../shared/desktop-messages";

interface Props {
  /** Ref compared against HEAD (branch, remote branch or tag). */
  target: string;
  onClose(): void;
}

/** One side of the comparison: header (name + count) over a scrollable list. */
export function CompareRefsDialog({ target, onClose }: Props) {
  const t = useT();
  const [view, setView] = useState<GitCompareView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await window.nerve.invoke("git:compareRefs", { ref: target });
        if (!alive) return;
        if (!res.ok) {
          setError(res.error ?? t("git.compareFailed"));
          return;
        }
        setView(res);
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      alive = false;
    };
  }, [target, t]);

  const currentLabel = view?.current ?? "HEAD";

  const renderRow = (c: GitCommitEntryView) => (
    <div className="nd-compare-row" key={c.hash} title={`${c.author} · ${c.date}`}>
      <span className="nd-compare-hash">{c.short}</span>
      <span className="nd-compare-subject">{c.subject}</span>
      <span className="nd-compare-meta">{c.author}</span>
      <span className="nd-compare-meta">{c.date.slice(0, 10)}</span>
    </div>
  );

  const renderSide = (label: string, items: GitCommitEntryView[], emptyHint: string) => (
    <div className="nd-compare-side">
      <div className="nd-compare-side-head">
        <Icon name="vcsBranch" size={12} className="nd-log-ic-branch" />
        <span className="nd-compare-side-name" title={label}>
          {label}
        </span>
        <span className="nd-compare-count">{items.length}</span>
      </div>
      <div className="nd-compare-list">
        {items.length === 0 ? <div className="nd-compare-empty">{emptyHint}</div> : items.map(renderRow)}
      </div>
    </div>
  );

  const identical = view !== null && view.onlyRef.length === 0 && view.onlyCurrent.length === 0;

  return (
    <div className="nd-overlay nd-overlay-center" onMouseDown={onClose}>
      <div className="nd-dialog nd-compare" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <header className="nd-push-head">
          <Icon name="diff" size={16} />
          <h2>{t("git.compareTitle", { ref: target, branch: view?.current ?? "HEAD" })}</h2>
          <button type="button" className="icon-btn nd-push-close" onClick={onClose} title={t("git.compareClose")}>
            <Icon name="x" size={15} />
          </button>
        </header>
        {error !== null ? (
          <div className="nd-compare-body">
            <div className="nd-compare-empty">{error}</div>
          </div>
        ) : view === null ? (
          /* Loading: no placeholder text — the dialog pops in with results directly. */
          <div className="nd-compare-body" />
        ) : identical ? (
          <div className="nd-compare-body">
            <div className="nd-compare-empty">{t("git.compareIdentical")}</div>
          </div>
        ) : (
          <div className="nd-compare-body">
            {renderSide(target, view.onlyRef, t("git.compareNone"))}
            {renderSide(currentLabel, view.onlyCurrent, t("git.compareNone"))}
          </div>
        )}
      </div>
    </div>
  );
}
