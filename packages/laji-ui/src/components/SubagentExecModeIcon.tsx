/**
 * M3 exec marker (title row, beside the status column).
 * Arrow language, so direction alone carries the meaning at 14px:
 * - async ⇉ — two parallel arrows flying out: dispatched together, collected later.
 * - sync  ⇄ — out and back: the parent blocks until the child run returns.
 */

interface Props {
  mode: "sync" | "async";
  className?: string;
  title?: string;
}

export function SubagentExecModeIcon({ mode, className = "", title }: Props) {
  return (
    <span
      className={`subagent-exec-mark subagent-exec-mark--icon ${className}`.trim()}
      title={title}
      aria-hidden={title ? undefined : true}
    >
      {mode === "async" ? (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
          <path d="M2.7 5.2h10.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <path
            d="M10.7 2.9 13.2 5.2 10.7 7.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M2.7 10.8h10.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <path
            d="M10.7 8.5 13.2 10.8 10.7 13.1"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
          <path d="M2.7 5.2h10.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <path
            d="M10.7 2.9 13.2 5.2 10.7 7.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M13.3 10.8H3.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <path
            d="M5.3 8.5 2.8 10.8 5.3 13.1"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
    </span>
  );
}
