import type { ReactNode } from "react";

/**
 * 三栏 grid：左留白 | 会话 | 右栏轮次导航（占满该列宽度）。
 * chat-edge-dock 在 chat-column 上绝对定位，不在 turn-nav 内预留宽度。
 */
export function ChatWorkspaceLayout({
  scroll,
  composer,
  turnNav,
}: {
  scroll: ReactNode;
  composer: ReactNode;
  turnNav?: ReactNode;
}) {
  return (
    <div className="workspace-symmetric">
      <div className="chat-rail-stage">{scroll}</div>
      <div className="workspace-center">{composer}</div>
      {turnNav ? (
        <div className="workspace-gutter-right">
          <div className="workspace-turn-nav-slot">{turnNav}</div>
        </div>
      ) : null}
    </div>
  );
}
