import { isImagePath } from "@laji/client-core/shared/prompt";
import { useT } from "../i18n";
import { FileTypeBadge } from "./FileTypeBadge";
import { Icon } from "./Icon";
import { InlineImageCard } from "./InlineImageCard";
import { useImageHoverPreview } from "./useImageHoverPreview";

interface Props {
  paths: string[];
  onRemove(path: string): void;
  onOpen(path: string): void;
  /** Return a data URL for image previews; omit when previews are unavailable. */
  loadPreview?: (path: string) => Promise<string | null>;
}

export function ComposerAttachments({ paths, onRemove, onOpen, loadPreview }: Props) {
  const t = useT();
  if (paths.length === 0) return null;

  const imagePaths = paths.filter(isImagePath);
  const filePaths = paths.filter((p) => !isImagePath(p));

  return (
    <>
      {imagePaths.length > 0 ? (
        <div className="composer-inline-images" aria-label={t("composer.attachments.aria")}>
          {imagePaths.map((path) => (
            <InlineImageCard
              key={path}
              path={path}
              loadPreview={loadPreview}
              onOpen={() => onOpen(path)}
              onRemove={() => onRemove(path)}
              variant="composer"
            />
          ))}
        </div>
      ) : null}
      {filePaths.length > 0 ? (
        <div className="composer-attachments" aria-label={t("composer.attachments.aria")}>
          {filePaths.map((path) => (
            <FileAttachmentChip
              key={path}
              path={path}
              onOpen={() => onOpen(path)}
              onRemove={() => onRemove(path)}
              loadPreview={loadPreview}
            />
          ))}
        </div>
      ) : null}
    </>
  );
}

function FileAttachmentChip({
  path,
  onOpen,
  onRemove,
  loadPreview,
}: {
  path: string;
  onOpen(): void;
  onRemove(): void;
  loadPreview?: (path: string) => Promise<string | null>;
}) {
  const t = useT();
  const hover = useImageHoverPreview({
    path,
    load: isImagePath(path) && loadPreview ? () => loadPreview(path) : undefined,
  });
  return (
    <div className="composer-attach-chip" data-attachment-path={path}>
      <button type="button" className="composer-attach-open" title={path} onClick={onOpen} {...hover.triggerProps}>
        <FileTypeBadge path={path} />
        <span className="composer-attach-name">{basename(path)}</span>
      </button>
      <button type="button" className="composer-attach-remove" title={t("composer.attachments.remove")} onClick={onRemove} aria-label={t("composer.attachments.remove")}>
        <Icon name="x" size={10} />
      </button>
      {hover.panel}
    </div>
  );
}

function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}
