import type { CheckpointRestoredItem } from "@laji/client-core/shared/model";
import { shortId } from "../format";
import { useT } from "../i18n";
import { Icon } from "./Icon";

/** Inline note for `CheckpointRestored`: the workspace was rolled back to a checkpoint of this run. */
export function CheckpointRestoredNote({ item, onRestore }: { item: CheckpointRestoredItem; onRestore(checkpointId: string): void }) {
  const t = useT();
  const parts = [t("restore.restored", { n: item.restored }), t("restore.deleted", { n: item.deleted })];
  if (item.skipped > 0) parts.push(t("restore.skipped", { n: item.skipped }));
  if (item.failed > 0) parts.push(t("restore.failed", { n: item.failed }));
  return (
    <div className={`compact-note restore-note ${item.failed > 0 ? "restore-failed" : ""}`} role="note" title={`checkpoint ${item.checkpointId}\nundo ${item.undoCheckpointId}`}>
      <Icon name="history" size={12} />
      <span>{t("restore.note", { id: shortId(item.checkpointId), parts: parts.join(", "), undo: shortId(item.undoCheckpointId) })}</span>
      <span className="spacer" />
      {item.undoCheckpointId !== "" && (
        <button className="link-btn" title={t("restore.undo.title", { id: item.undoCheckpointId })} onClick={() => onRestore(item.undoCheckpointId)}>
          {t("restore.undo")}
        </button>
      )}
    </div>
  );
}
