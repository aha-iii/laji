import type { ConnectionState } from "@laji/client-core/shared/model";
import { useT } from "../i18n";
import { Icon } from "./Icon";

interface Props {
  connection: ConnectionState;
  onReconnect(): void;
  /** @deprecated use onReconnect (recover escalates to engine start when needed) */
  onRestart?(): void;
}

/** Shown above the conversation while the engine link is down or being re-established. */
export function ConnectionBar({ connection, onReconnect }: Props) {
  const t = useT();
  const reconnecting = connection.status === "connecting" || connection.status === "starting";
  const statusText =
    connection.status === "starting"
      ? t("conn.starting")
      : connection.status === "connecting"
        ? t("conn.connecting")
        : t("conn.unreachable");
  return (
    <div className={`connbar connbar-${connection.status}`} role="status">
      {reconnecting ? <span className="spinner" aria-label={statusText} /> : <Icon name="warning" />}
      <span className="connbar-text">{reconnecting ? statusText : t("conn.unreachable")}</span>
      {!reconnecting && (
        <button className="btn btn-primary btn-sm" onClick={onReconnect} title={t("conn.recover.title")}>
          {t("conn.recover")}
        </button>
      )}
    </div>
  );
}
