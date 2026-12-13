import type { MediaRejectedItem } from "@laji/client-core/shared/model";
import { useT, type MessageKey } from "../i18n";
import { Icon } from "./Icon";

/** Inline note when Media Plane rejects an attachment (vision unsupported, budget, etc.). */
export function MediaRejectedNote({ item }: { item: MediaRejectedItem }) {
  const t = useT();
  const name = basename(item.path);
  const reasonKey = mediaRejectReasonKey(item.reason);
  const showRawReason =
    reasonKey === "mediaRejected.reason.generic" && item.reason.trim() !== "";
  return (
    <div className="compact-note media-rejected-note" role="note" title={item.path}>
      <Icon name="warning" size={12} />
      <span>
        {t("mediaRejected.title", { name })}
        <span className="muted">
          {" · "}
          {showRawReason ? item.reason : t(reasonKey)}
        </span>
      </span>
    </div>
  );
}

function mediaRejectReasonKey(reason: string): MessageKey {
  switch (reason.trim().toLowerCase()) {
    case "vision_unsupported":
      return "mediaRejected.reason.visionUnsupported";
    case "not_found":
      return "mediaRejected.reason.notFound";
    case "path_escape":
      return "mediaRejected.reason.pathEscape";
    case "over_budget":
      return "mediaRejected.reason.overBudget";
    case "over_bytes":
      return "mediaRejected.reason.overBytes";
    case "binary":
      return "mediaRejected.reason.binary";
    case "unsupported_format":
      return "mediaRejected.reason.unsupportedFormat";
    default:
      return reason.trim() === "" ? "mediaRejected.reason.unknown" : "mediaRejected.reason.generic";
  }
}

function basename(p: string): string {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i < 0 ? p : p.slice(i + 1);
}
