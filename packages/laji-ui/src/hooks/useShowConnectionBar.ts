import { useEffect, useState } from "react";

import { CONNECTION_BAR_GRACE_MS, shouldShowConnectionBar } from "@laji/client-core/daemon/connection-ux";
import type { ConnectionState } from "@laji/client-core/shared/model";

/** Re-render when grace expires so sustained disconnects surface the ConnectionBar. */
export function useShowConnectionBar(connection: ConnectionState | null): boolean {
  const [show, setShow] = useState(() => shouldShowConnectionBar(connection));

  useEffect(() => {
    if (!connection || connection.status !== "disconnected") {
      setShow(false);
      return;
    }
    const since = connection.disconnectedSinceMs ?? Date.now();
    const elapsed = Date.now() - since;
    const delay = Math.max(0, CONNECTION_BAR_GRACE_MS - elapsed);
    if (delay === 0) {
      setShow(true);
      return;
    }
    setShow(false);
    const timer = setTimeout(() => setShow(true), delay);
    return () => clearTimeout(timer);
  }, [connection?.status, connection?.disconnectedSinceMs]);

  return show;
}
