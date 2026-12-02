import type { ReactNode } from "react";

interface Action {
  key: string;
  label: ReactNode;
  variant?: "primary" | "danger" | "default";
  disabled?: boolean;
  onClick?: () => void;
}

interface Props {
  actions: Action[];
  ariaLabel?: string;
  className?: string;
}

/** Left-aligned harness detail chip buttons (Write / Plan / Questions). */
export function HarnessDetailActions({ actions, ariaLabel, className }: Props) {
  if (actions.length === 0) return null;
  return (
    <div className={`harness-detail-actions${className ? ` ${className}` : ""}`} role="group" aria-label={ariaLabel}>
      {actions.map((a) => (
        <button
          key={a.key}
          type="button"
          className={`harness-detail-chip harness-detail-chip--${a.variant ?? "default"}`}
          disabled={a.disabled}
          onClick={a.onClick}
        >
          {a.label}
        </button>
      ))}
    </div>
  );
}

export function HarnessDetailLayer({ children, pending }: { children: ReactNode; pending?: boolean }) {
  return (
    <div className={`harness-detail-layer${pending ? " harness-detail-layer--pending" : ""}`}>{children}</div>
  );
}
