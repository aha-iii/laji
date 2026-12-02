import type { CompactionArchivePayload } from "@laji/client-core/shared/model";
import { useT } from "../i18n";

export function CompactionArchiveModal({
  open,
  loading,
  error,
  archive,
  onClose,
}: {
  open: boolean;
  loading: boolean;
  error: string | null;
  archive: CompactionArchivePayload | null;
  onClose(): void;
}) {
  const t = useT();
  if (!open) return null;
  return (
    <div className="compaction-modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="compaction-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("compact.archive.title")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="compaction-modal-head">
          <strong>{t("compact.archive.title")}</strong>
          <button type="button" className="btn btn-link btn-sm" onClick={onClose}>
            {t("compact.archive.close")}
          </button>
        </div>
        {loading && <p className="compaction-modal-muted">{t("compact.archive.loading")}</p>}
        {error && <p className="compaction-modal-error">{error}</p>}
        {archive && (
          <div className="compaction-modal-body">
            <section>
              <h4>{t("compact.archive.summary")}</h4>
              <pre className="compaction-modal-pre">{archive.summaryText}</pre>
            </section>
            <section>
              <h4>{t("compact.archive.middle")}</h4>
              <pre className="compaction-modal-pre">{archive.replacedMiddleJson}</pre>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
