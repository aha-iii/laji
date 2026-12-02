import { useState, type ReactNode } from "react";

import type { MemoryEntryKind } from "../memory-parse";
import { parseMemoryMarkdown } from "../memory-parse";
import type { MemoryFileSection, MemoryOpRow, MemoryView, SessionMemoryRow } from "../memory-view";
import { useT } from "../i18n";
import type { MessageKey } from "../i18n";
import { MemoryFileLink } from "./MemoryFileLink";

const PAGE_SIZE = 5;

function entryKindLabel(
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
  kind: MemoryEntryKind,
): string {
  switch (kind) {
    case "session_digest":
      return t("memory.panel.entry.session");
    case "remember":
      return t("memory.panel.entry.remember");
    default:
      return t("memory.panel.entry.other");
  }
}

function formatRelative(ms: number): string {
  if (ms <= 0) return "";
  const days = Math.floor((Date.now() - ms) / 86_400_000);
  if (days > 0) return `${days}d`;
  const hours = Math.floor((Date.now() - ms) / 3_600_000);
  if (hours > 0) return `${hours}h`;
  return "recent";
}

function formatAsideDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (m) return `${m[2]}-${m[3]}`;
  return iso;
}

function isLongText(text: string): boolean {
  return text.length > 96 || text.includes("\n");
}

/** Fixed-height preview; full text in hover popover. */
function ClampedText({ text, className = "memory-panel-row-text" }: { text: string; className?: string }) {
  const t = useT();
  const long = isLongText(text);
  return (
    <div className="memory-panel-row-clip">
      <p className={className}>{text}</p>
      {long ? (
        <div className="memory-panel-row-popover" role="tooltip">
          <p className="memory-panel-row-popover-text">{text}</p>
          <span className="memory-panel-row-popover-hint">{t("memory.panel.hoverHint")}</span>
        </div>
      ) : null}
    </div>
  );
}

function LoadMoreButton({ hidden, remaining, onClick }: { hidden: number; remaining: number; onClick: () => void }) {
  const t = useT();
  if (hidden <= 0) return null;
  return (
    <button type="button" className="memory-panel-load-more" onClick={onClick}>
      {t("memory.panel.loadMore", { count: String(remaining) })}
    </button>
  );
}

function PagedList<T>({
  items,
  renderItem,
  itemKey,
}: {
  items: T[];
  renderItem: (item: T) => ReactNode;
  itemKey: (item: T, index: number) => string;
}) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? items : items.slice(0, PAGE_SIZE);
  const hidden = Math.max(0, items.length - PAGE_SIZE);

  return (
    <>
      <ul className="memory-panel-list">
        {visible.map((item, i) => (
          <li key={itemKey(item, i)}>{renderItem(item)}</li>
        ))}
      </ul>
      {!expanded ? (
        <LoadMoreButton hidden={hidden} remaining={hidden} onClick={() => setExpanded(true)} />
      ) : null}
    </>
  );
}

function MarkdownEntryRow({
  date,
  kind,
  body,
  kindLabel,
}: {
  date: string;
  kind: MemoryEntryKind;
  body: string;
  kindLabel: string;
}) {
  return (
    <div className={`memory-panel-row kind-${kind}`}>
      <div className="memory-panel-row-aside">
        {date ? (
          <time className="memory-panel-row-when" dateTime={date}>
            {formatAsideDate(date)}
          </time>
        ) : (
          <span className="memory-panel-row-when">—</span>
        )}
        <span className="memory-panel-row-kind">{kindLabel}</span>
      </div>
      <div className="memory-panel-row-main">
        <ClampedText text={body} />
      </div>
    </div>
  );
}

function SessionSummaryRow({ row }: { row: SessionMemoryRow }) {
  const t = useT();
  const excerpt = row.outcomeExcerpt.trim() || t("memory.panel.sessionNoExcerpt");
  const title = row.title.trim() || row.sessionRootRunId;
  return (
    <div className="memory-panel-row">
      <div className="memory-panel-row-aside">
        <span className="memory-panel-row-when">{formatRelative(row.updatedAtMs)}</span>
        <span className="memory-panel-row-kind">{t("memory.panel.sessionOtherShort")}</span>
      </div>
      <div className="memory-panel-row-main">
        <p className="memory-panel-row-title">{title}</p>
        <ClampedText text={excerpt} />
        {row.filesChanged.length > 0 ? (
          <p className="memory-panel-row-foot">
            {t("memory.panel.sessionFiles", { count: String(row.filesChanged.length) })}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function MemoryMarkdownBlock({
  section,
  onOpenFile,
}: {
  section: MemoryFileSection;
  onOpenFile?: (path: string) => void;
}) {
  const t = useT();
  const text = section.text?.trim() ?? "";
  const entries = text ? parseMemoryMarkdown(text) : [];
  const reversed = [...entries].reverse();
  const scopeKey =
    section.id === "project" ? "memory.panel.scopeProjectShort" : "memory.panel.scopeGlobalShort";
  const titleKey = section.id === "project" ? "memory.panel.project" : "memory.panel.global";

  return (
    <section className="memory-panel-block">
      <header className="memory-panel-block-head">
        <div className="memory-panel-block-title-row">
          <h3 className="memory-panel-block-title">
            <span className="memory-panel-inject-dot" title={t("memory.panel.injected")} />
            {t(titleKey)}
          </h3>
          {entries.length > 0 ? (
            <span className="memory-panel-block-count">
              {t("memory.panel.entryCount", { count: String(entries.length) })}
            </span>
          ) : null}
        </div>
        <p className="memory-panel-block-sub">{t(scopeKey)}</p>
        <div className="memory-panel-toolbar">
          <MemoryFileLink path={section.path} onOpen={onOpenFile} />
        </div>
      </header>
      {reversed.length > 0 ? (
        <PagedList
          items={reversed}
          itemKey={(entry, i) => `${entry.date}-${i}`}
          renderItem={(entry) => (
            <MarkdownEntryRow
              date={entry.date}
              kind={entry.kind}
              body={entry.body}
              kindLabel={entryKindLabel(t, entry.kind)}
            />
          )}
        />
      ) : (
        <p className="memory-panel-block-empty">{t("memory.panel.noData")}</p>
      )}
    </section>
  );
}

function MemorySessionsBlock({
  sessions,
  stateDbPath,
  onOpenFile,
}: {
  sessions: SessionMemoryRow[];
  stateDbPath: string | null;
  onOpenFile?: (path: string) => void;
}) {
  const t = useT();
  const hasSessions = sessions.length > 0;

  return (
    <section className="memory-panel-block is-sessions">
      <header className="memory-panel-block-head">
        <div className="memory-panel-block-title-row">
          <h3 className="memory-panel-block-title">
            <span className="memory-panel-inject-dot" title={t("memory.panel.injected")} />
            {t("memory.panel.sessions")}
          </h3>
          {hasSessions ? (
            <span className="memory-panel-block-count">
              {t("memory.panel.entryCount", { count: String(sessions.length) })}
            </span>
          ) : null}
        </div>
        <p className="memory-panel-block-sub">{t("memory.panel.scopeSessionsShort")}</p>
        {stateDbPath ? (
          <div className="memory-panel-toolbar">
            <MemoryFileLink path={stateDbPath} label="state.db" onOpen={onOpenFile} />
          </div>
        ) : null}
      </header>
      {hasSessions ? (
        <PagedList
          items={sessions}
          itemKey={(row) => row.sessionRootRunId}
          renderItem={(row) => <SessionSummaryRow row={row} />}
        />
      ) : (
        <p className="memory-panel-block-empty">{t("memory.panel.noData")}</p>
      )}
    </section>
  );
}

/** 当前 session 的记忆操作审计：为什么记住了 / 为什么被拒 / 本轮注入了什么。 */
function MemoryOpsBlock({ ops, path }: { ops: MemoryOpRow[]; path: string | null }) {
  const t = useT();
  return (
    <section className="memory-panel-block is-ops">
      <header className="memory-panel-block-head">
        <div className="memory-panel-block-title-row">
          <h3 className="memory-panel-block-title">{t("memory.panel.ops")}</h3>
          {ops.length > 0 ? (
            <span className="memory-panel-block-count">
              {t("memory.panel.entryCount", { count: String(ops.length) })}
            </span>
          ) : null}
        </div>
        <p className="memory-panel-block-sub">{t("memory.panel.opsHint")}</p>
        {path ? <p className="memory-panel-block-sub">{path}</p> : null}
      </header>
      {ops.length > 0 ? (
        <ul className="memory-panel-ops">
          {ops.map((op) => (
            <li key={`${op.runId}-${op.tsMs}-${op.kind}`} className="memory-panel-ops-row">
              <span className="memory-panel-ops-kind">{op.kind}</span>
              <span className="memory-panel-ops-text">{op.summary}</span>
              <span className="memory-panel-ops-time">{formatRelative(op.tsMs)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="memory-panel-block-empty">{t("memory.panel.opsEmpty")}</p>
      )}
    </section>
  );
}

/** Project / global markdown memory + injected session summaries. */
export function MemoryPanel({
  data,
  loading,
  error,
  onOpenFile,
}: {
  data: MemoryView | null;
  loading: boolean;
  error: string | null;
  onOpenFile?: (path: string) => void;
}) {
  const t = useT();

  if (loading) {
    return (
      <div className="memory-panel-body" role="status">
        <p className="memory-panel-empty-center">{t("memory.panel.loading")}</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="memory-panel-body" role="alert">
        <p className="memory-panel-error">{error}</p>
      </div>
    );
  }

  const sections = data?.sections ?? [];
  const projectSection = sections.find((s) => s.id === "project");
  const globalSection = sections.find((s) => s.id === "global");
  const sessions = data?.sessionSummaries ?? [];
  const ops = data?.ops ?? [];
  const hasAnyContent =
    sections.some((s) => s.text != null && s.text.trim() !== "") ||
    sessions.length > 0 ||
    ops.length > 0;

  if (!hasAnyContent && !projectSection && !globalSection) {
    return (
      <div className="memory-panel-body" role="region" aria-label={t("memory.panel.aria")}>
        <div className="memory-panel-empty-center">
          <p className="memory-panel-empty-title">{t("memory.panel.emptyTitle")}</p>
          <p className="memory-panel-empty-hint">{t("memory.panel.emptyHint")}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="memory-panel-body" role="region" aria-label={t("memory.panel.aria")}>
      {projectSection ? (
        <MemoryMarkdownBlock section={projectSection} onOpenFile={onOpenFile} />
      ) : null}
      <MemorySessionsBlock
        sessions={sessions}
        stateDbPath={data?.stateDbPath ?? null}
        onOpenFile={onOpenFile}
      />
      <MemoryOpsBlock ops={ops} path={data?.opsPath ?? null} />
      {globalSection ? (
        <MemoryMarkdownBlock section={globalSection} onOpenFile={onOpenFile} />
      ) : null}
    </div>
  );
}
