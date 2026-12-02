interface ToolbarAction {
  key: string;
  label: string;
  active?: boolean;
  onClick: () => void;
}

export type { ToolbarAction };

interface Props {
  label: string;
  actions: ToolbarAction[];
}

export function RichMediaToolbar({ label, actions }: Props) {
  const showLabel = label.trim().length > 0;
  return (
    <header className={showLabel ? "rc-toolbar" : "rc-toolbar rc-toolbar--actions-only"}>
      {showLabel ? (
        <span className="rc-toolbar-label" title={label}>
          {label}
        </span>
      ) : null}
      <div className="rc-toolbar-actions">
        {actions.map((a) => (
          <button key={a.key} type="button" className={a.active ? "rc-tool-btn active" : "rc-tool-btn"} onClick={a.onClick}>
            {a.label}
          </button>
        ))}
      </div>
    </header>
  );
}
