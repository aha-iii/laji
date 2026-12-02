interface Props {
  label: string;
  value: number;
  tone?: "default" | "ok" | "warn" | "error" | "muted";
  active?: boolean;
  onClick?(): void;
}

export function HubStatChip({ label, value, tone = "default", active = false, onClick }: Props) {
  const className = `nd-hub-stat ${tone}${active ? " active" : ""}${onClick ? " clickable" : ""}`;
  if (onClick) {
    return (
      <button type="button" className={className} onClick={onClick} aria-pressed={active}>
        <span className="nd-hub-stat-value">{value}</span>
        <span className="nd-hub-stat-label">{label}</span>
      </button>
    );
  }
  return (
    <span className={className}>
      <span className="nd-hub-stat-value">{value}</span>
      <span className="nd-hub-stat-label">{label}</span>
    </span>
  );
}
