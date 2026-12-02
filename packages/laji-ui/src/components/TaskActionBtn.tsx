import type { MouseEvent } from "react";

import { useT } from "../i18n";
import { Icon } from "./Icon";

interface ActionProps {
  onClick(e?: MouseEvent): void;
  disabled?: boolean;
  title?: string;
  className?: string;
}

/** Start / dequeue — paper-plane icon, same chrome as queue edit/remove. */
export function TaskStartBtn({ onClick, disabled, title, className }: ActionProps) {
  const t = useT();
  const label = title ?? t("composer.taskHub.start.title");
  return (
    <button
      type="button"
      className={`icon-btn task-action-btn task-start-btn${className ? ` ${className}` : ""}`}
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
    >
      <Icon name="send" size={13} />
    </button>
  );
}

/** Cancel run — filled square icon, same chrome as queue row actions. */
export function TaskCancelBtn({ onClick, disabled, title, className }: ActionProps) {
  const t = useT();
  const label = title ?? t("runbar.cancel.title");
  return (
    <button
      type="button"
      className={`icon-btn task-action-btn task-cancel-btn${className ? ` ${className}` : ""}`}
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
    >
      <Icon name="stop" size={13} />
    </button>
  );
}
