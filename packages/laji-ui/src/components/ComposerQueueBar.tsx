import { useT } from "../i18n";
import { Icon } from "./Icon";

export interface QueuedComposerItem {
  id: number;
  preview: string;
}

interface Props {
  items: QueuedComposerItem[];
  onRemove(id: number): void;
  onStartMultitasking(): void;
}

export function ComposerQueueBar({ items, onRemove, onStartMultitasking }: Props) {
  const t = useT();
  if (items.length === 0) return null;

  const first = items[0]!;

  return (
    <div className="composer-queue-bar" aria-live="polite">
      <div className="composer-queue-card">
        <span className="composer-queue-badge">
          <Icon name="history" size={12} />
          {t(items.length === 1 ? "composer.queue.count.one" : "composer.queue.count.other", { n: items.length })}
        </span>
        <span className="composer-queue-preview" title={first.preview}>
          {first.preview}
        </span>
        <div className="composer-queue-actions">
          <button type="button" className="composer-queue-multitask" onClick={onStartMultitasking}>
            {t("composer.queue.startMultitask")}
            <Icon name="chevron" size={12} className="composer-queue-chev" />
          </button>
          <button
            type="button"
            className="composer-queue-remove"
            title={t("composer.queue.remove")}
            aria-label={t("composer.queue.remove")}
            onClick={() => onRemove(first.id)}
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      </div>
    </div>
  );
}
