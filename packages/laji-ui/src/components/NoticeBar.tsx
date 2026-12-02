import { useT } from "../i18n";
import type { Notice } from "../state";
import { Icon } from "./Icon";

export function NoticeBar({ notice, onDismiss }: { notice: Notice; onDismiss(): void }) {
  const t = useT();
  return (
    <div className={`notice notice-${notice.level}`} role={notice.level === "error" ? "alert" : "status"}>
      {notice.level === "error" && <Icon name="warning" />}
      <span className="notice-text">{notice.message}</span>
      <button className="icon-btn" title={t("notice.dismiss")} onClick={onDismiss}>
        <Icon name="x" />
      </button>
    </div>
  );
}
