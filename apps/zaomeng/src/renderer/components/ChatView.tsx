// Standalone shell stub for the host Agent `ChatView`. The standalone client does
// not yet embed the daemon session surface; the "对话" tab renders this placeholder
// until the engine/session integration lands.
import type { ReactElement } from "react";

export function ChatView(_props: Record<string, unknown>): ReactElement {
  return (
    <div className="zm-chat-placeholder" style={{ padding: 24, color: "var(--zm-muted, #9aa1ad)" }}>
      完整对话将在会话引擎接入后提供。
    </div>
  );
}
