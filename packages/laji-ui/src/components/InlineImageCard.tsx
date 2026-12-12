import { useCallback, useEffect, useState } from "react";

import { copyImageFromUrl, downloadImageFromUrl } from "../image-actions";
import { useT } from "../i18n";
import { Icon } from "./Icon";
import { ImageContextMenu } from "./ImageContextMenu";
import { useImageHoverPreview } from "./useImageHoverPreview";

interface Props {
  path: string;
  loadPreview?: (path: string) => Promise<string | null>;
  onOpen?(): void;
  onRemove?(): void;
  variant?: "composer" | "message";
}

/** Shared thumbnail cap for composer attachments and sent user messages. */
const THUMB_MAX_W = 100;
const THUMB_MAX_H = 60;

/** Inline workspace image preview (composer attachment or sent user message). */
export function InlineImageCard({ path, loadPreview, onOpen, onRemove, variant = "composer" }: Props) {
  const t = useT();
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(loadPreview));
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);

  const openContextMenu = useCallback(
    (e: React.MouseEvent) => {
      if (!url) return;
      e.preventDefault();
      e.stopPropagation();
      setMenu({ x: e.clientX, y: e.clientY });
    },
    [url],
  );

  const copyImage = useCallback(async () => {
    if (!url) return;
    try {
      await copyImageFromUrl(url);
    } catch (err) {
      // 静默失败最难查：菜单点了没反应，剪贴板里还是上一次的图。
      console.error("copy image failed", err);
    }
  }, [url]);

  const downloadImage = useCallback(() => {
    if (!url) return;
    downloadImageFromUrl(url, basename(path));
  }, [url, path]);

  useEffect(() => {
    if (!loadPreview) {
      setUrl(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void loadPreview(path).then(
      (previewUrl) => {
        if (cancelled) return;
        setUrl(previewUrl);
        setLoading(false);
      },
      () => {
        if (!cancelled) {
          setUrl(null);
          setLoading(false);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [loadPreview, path]);

  const name = basename(path);
  const hover = useImageHoverPreview({ path, src: url });

  return (
    <div
      className={`inline-image-card inline-image-card-${variant}`}
      data-attachment-path={path}
      style={{ width: THUMB_MAX_W, maxWidth: `min(${THUMB_MAX_W}px, 100%)` }}
      {...hover.triggerProps}
    >
      {onRemove ? (
        <button
          type="button"
          className="inline-image-card-remove"
          title={t("composer.attachments.remove")}
          aria-label={t("composer.attachments.remove")}
          onClick={onRemove}
        >
          <Icon name="x" size={12} />
        </button>
      ) : null}
      <button
        type="button"
        className="inline-image-card-body"
        title={path}
        onClick={onOpen}
        disabled={!onOpen}
        style={{ width: "100%", maxWidth: THUMB_MAX_W }}
      >
        {url ? (
          <img
            src={url}
            alt={name}
            onContextMenu={openContextMenu}
            style={{
              width: "100%",
              maxWidth: THUMB_MAX_W,
              maxHeight: THUMB_MAX_H,
              objectFit: "cover",
              display: "block",
            }}
          />
        ) : loading ? (
          <div className="inline-image-card-placeholder">{t("composer.attachments.loading")}</div>
        ) : (
          <div className="inline-image-card-placeholder">{t("composer.attachments.previewUnavailable")}</div>
        )}
      </button>
      <div className="inline-image-card-caption" title={path}>
        {name}
      </div>
      <ImageContextMenu
        open={menu !== null}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        disabled={!url}
        onClose={() => setMenu(null)}
        onCopy={() => void copyImage()}
        onDownload={downloadImage}
      />
      {hover.panel}
    </div>
  );
}

function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}
