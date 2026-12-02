// Open / focus Laji Code. Icon-only (external arrow) or optional text label.

import { TtyExternalIcon } from "./terminal/TtyChrome";

interface Props {
  /** Only `loading` changes the button look; `open` uses the same idle chrome. */
  state: "idle" | "loading" | "open";
  title: string;
  ariaLabel: string;
  /** Visible caption, e.g. "IDE". Omit for icon-only. */
  label?: string;
  /** terminal 皮肤：换用 V3 方角细线图标（default 皮肤保持原 lucide 风）。 */
  tty?: boolean;
  /** terminal 皮肤下的命令胶囊文案（如 ":code"）；给了就替代图标渲染。 */
  cmd?: string;
  onClick(): void;
}

/** Open Laji Code — external-open arrow (icon-only in top bar). */
function CodeLaunchIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M6.5 17.5 17.5 6.5"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
      />
      <path
        d="M9.5 6.5h8v8"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function OpenCodeLaunchButton(props: Props) {
  const loading = props.state === "loading";
  const chip = props.tty === true && props.cmd !== undefined;

  return (
    <button
      type="button"
      className={`nd-sidebar-open-code${props.label ? " nd-ide-launch" : ""}${chip ? " tty-cmd" : ""}`}
      {...(loading ? { "data-state": "loading" } : {})}
      title={props.title}
      aria-label={props.ariaLabel}
      disabled={loading}
      onClick={props.onClick}
    >
      <span className="nd-open-code-spinner" aria-hidden="true" />
      {chip ? (
        <span className="tty-cmd-chip">{props.cmd}</span>
      ) : (
        <span className="nd-open-code-icon" aria-hidden="true">
          {props.tty ? <TtyExternalIcon /> : <CodeLaunchIcon />}
        </span>
      )}
      {props.label ? <span className="nd-ide-launch-label">{props.label}</span> : null}
    </button>
  );
}
