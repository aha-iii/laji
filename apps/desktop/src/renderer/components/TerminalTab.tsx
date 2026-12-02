// Integrated terminal (xterm.js in the renderer, node-pty in the main process).
// Input and resize go over IPC; output arrives as `terminal:data` events. When
// node-pty is not loadable the error and the platform fix are shown instead of
// an empty pane.

import { useCallback, useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

import { invoke, onDesktopEvent } from "../bridge";
import { useT } from "../i18n";

interface Props {
  theme: "light" | "dark";
  /** Changing this remounts the terminal (workspace switch → new cwd). */
  workspaceKey: string;
}

const DARK = { background: "#161616", foreground: "#d4d4d4", cursor: "#d4d4d4", selectionBackground: "#264f78" };
const LIGHT = { background: "#ffffff", foreground: "#24292f", cursor: "#24292f", selectionBackground: "#add6ff" };

export function TerminalTab({ theme, workspaceKey }: Props) {
  const t = useT();
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const idRef = useRef<string | null>(null);
  const [failure, setFailure] = useState<{ error: string; hint: string } | null>(null);
  const [attempt, setAttempt] = useState(0);

  const retry = useCallback(() => {
    setFailure(null);
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const terminal = new Terminal({
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--laji-editor-font-family") || "monospace",
      fontSize: 12.5,
      cursorBlink: true,
      convertEol: false,
      scrollback: 5_000,
      theme: theme === "dark" ? DARK : LIGHT,
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(element);
    fitAddon.fit();
    term.current = terminal;
    fit.current = fitAddon;

    let disposed = false;
    let offData: (() => void) | null = null;

    void invoke("terminal:create", { cols: terminal.cols, rows: terminal.rows }).then(
      (res) => {
        if (disposed) {
          if (res.ok) void invoke("terminal:kill", { id: res.id });
          return;
        }
        if (!res.ok) {
          setFailure({ error: res.error, hint: res.hint });
          return;
        }
        idRef.current = res.id;
        offData = onDesktopEvent((ev) => {
          if (ev.type === "terminal:data" && ev.id === res.id) terminal.write(ev.data);
          else if (ev.type === "terminal:exit" && ev.id === res.id) {
            terminal.writeln(`\r\n\u001b[90m${t("terminal.exited", { code: ev.exitCode })}\u001b[0m`);
            idRef.current = null;
          }
        });
        terminal.onData((data) => {
          if (idRef.current) void invoke("terminal:write", { id: idRef.current, data });
        });
      },
      (e: unknown) => {
        if (!disposed) setFailure({ error: e instanceof Error ? e.message : String(e), hint: "" });
      },
    );

    const observer = new ResizeObserver(() => {
      try {
        fitAddon.fit();
      } catch {
        // The panel can be hidden mid-measure; the next observation fits again.
        return;
      }
      if (idRef.current) void invoke("terminal:resize", { id: idRef.current, cols: terminal.cols, rows: terminal.rows });
    });
    observer.observe(element);

    return () => {
      disposed = true;
      observer.disconnect();
      offData?.();
      if (idRef.current) void invoke("terminal:kill", { id: idRef.current });
      idRef.current = null;
      terminal.dispose();
      term.current = null;
      fit.current = null;
    };
    // A new pty is spawned only when the workspace (cwd) changes or the user
    // retries; theme changes are applied to the live terminal by the next effect.
  }, [workspaceKey, attempt]);

  useEffect(() => {
    const terminal = term.current;
    if (terminal) terminal.options.theme = theme === "dark" ? DARK : LIGHT;
  }, [theme]);

  if (failure) {
    return (
      <div className="nd-terminal-error">
        <div>{t("terminal.unavailable", { error: failure.error })}</div>
        {failure.hint !== "" && (
          <div>
            {t("terminal.hint", { hint: "" })}
            <code>{failure.hint}</code>
          </div>
        )}
        <div>
          <button className="btn btn-secondary btn-sm" onClick={retry}>
            {t("terminal.retry")}
          </button>
        </div>
      </div>
    );
  }

  return <div className="nd-terminal" ref={host} />;
}
