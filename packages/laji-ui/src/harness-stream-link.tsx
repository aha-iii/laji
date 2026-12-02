import type { MouseEvent, ReactNode } from "react";

import type { IconName } from "./components/Icon";
import { Icon } from "./components/Icon";

/** Only wait subagent + Side read_tool_artifact use a micro-logo before the label (Harness prototype 定稿). */
export type HarnessStreamLinkLead = "subagent_wait" | "side_result";

const LEAD_ICON: Record<HarnessStreamLinkLead, IconName> = {
  subagent_wait: "send",
  side_result: "box",
};

interface StreamLinkButtonProps {
  linkLead?: HarnessStreamLinkLead;
  className?: string;
  title?: string;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  /** Right-click on the path token: suppress the native menu and hand off to the file menu. */
  onContextMenu?: (e: MouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
}

export function HarnessStreamLinkButton({
  linkLead,
  className,
  title,
  onClick,
  onContextMenu,
  children,
}: StreamLinkButtonProps) {
  const lead = linkLead ? LEAD_ICON[linkLead] : null;
  return (
    <button
      type="button"
      className={`harness-stream-path${linkLead ? " harness-stream-link--lead" : ""}${className ? ` ${className}` : ""}`.trim()}
      title={title}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      {lead ? (
        <span className="harness-stream-link-lead" aria-hidden>
          <Icon name={lead} size={10} />
        </span>
      ) : null}
      {children}
    </button>
  );
}
