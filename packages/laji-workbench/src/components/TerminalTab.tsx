// Single integrated terminal instance (xterm.js + host PTY).

import { useCallback, useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

import type { WorkbenchHost } from "../host";
import { useWorkbenchHost } from "../host";

interface Props {
  theme: "light" | "dark";
  workspaceKey: string;
  /** Stable key for this tab instance (remount when profile or workspace changes). */
  instanceKey: string;
  profileId: string;
  active: boolean;
  /** Parent panel tab visible (layout not `display:none`). */
  panelVisible?: boolean;
  onLabel(label: string): void;
  onExit(): void;
}

interface TerminalCreateOk {
  ok: true;
  id: string;
  shell: string;
  profileId: string;
}

interface TerminalCreateFail {
  ok: false;
  error: string;
  hint: string;
}

const DARK = { background: "#161616", foreground: "#d4d4d4", cursor: "#d4d4d4", selectionBackground: "#264f78" };
const LIGHT = { background: "#ffffff", foreground: "#24292f", cursor: "#24292f", selectionBackground: "#add6ff" };

function waitForNonZeroLayout(el: HTMLElement): Promise<void> {
  return new Promise((resolve) => {
    const tick = () => {
      if (el.offsetWidth > 0 && el.offsetHeight > 0) {
        resolve();
        return;
      }
      requestAnimationFrame(tick);
    };
    tick();
  });
}

function fitTerminal(fitAddon: FitAddon, terminal: Terminal, invoke: WorkbenchHost["invoke"], id: string | null) {
  try {
    fitAddon.fit();
  } catch {
    return;
  }
  if (id) void invoke("terminal:resize", { id, cols: terminal.cols, rows: terminal.rows });
}

/** 复制当前选中到剪贴板；无选中返回 false。 */
function copySelection(terminal: Terminal): boolean {
  const sel = terminal.getSelection();
  if (!sel) return false;
  void navigator.clipboard.writeText(sel).catch(() => {});
  terminal.clearSelection();
  return true;
}

/** 从剪贴板粘贴进 PTY（走 xterm paste：\n→\r、bracketed paste 由 shell 处理）。 */
function pasteClipboard(terminal: Terminal): void {
  void navigator.clipboard
    .readText()
    .then((text) => {
      if (text) terminal.paste(text);
    })
    .catch(() => {});
}

/** xterm 键盘钩子：接住被 xterm 吞掉的剪贴板/缩放快捷键（Ctrl+V 是 0x16 控制字符，
 * Ctrl+Shift+C/V 默认无处理）。返回 false = xterm 不再处理该按键。 */
function clipboardKeyHandler(terminal: Terminal, fit: FitAddon, ev: KeyboardEvent): boolean {
  if (ev.type !== "keydown") return true;
  const ctrl = ev.ctrlKey && !ev.altKey && !ev.metaKey;
  if (ctrl && ev.shiftKey && (ev.code === "KeyC" || ev.code === "KeyV")) {
    if (ev.code === "KeyC") copySelection(terminal);
    else pasteClipboard(terminal);
    ev.preventDefault();
    ev.stopPropagation();
    return false;
  }
  // Windows 终端惯例：Ctrl+Insert 复制、Shift+Insert 粘贴（不与 shell 冲突）
  if (ctrl && !ev.shiftKey && ev.key === "Insert") {
    copySelection(terminal);
    ev.preventDefault();
    ev.stopPropagation();
    return false;
  }
  if (ev.shiftKey && !ev.ctrlKey && ev.key === "Insert") {
    pasteClipboard(terminal);
    ev.preventDefault();
    ev.stopPropagation();
    return false;
  }
  // 字号缩放（VS Code / Windows Terminal 同款）：Ctrl+= 放大、Ctrl+- 缩小、Ctrl+0 复位
  if (ctrl && (ev.key === "=" || ev.key === "+" || ev.key === "-" || ev.key === "0")) {
    const base = 12.5;
    const cur = terminal.options.fontSize ?? base;
    if (ev.key === "0") terminal.options.fontSize = base;
    else terminal.options.fontSize = Math.min(28, Math.max(8, cur + (ev.key === "-" ? -1 : 1)));
    try {
      fit.fit();
    } catch {
      /* container not laid out yet */
    }
    ev.preventDefault();
    ev.stopPropagation();
    return false;
  }
  return true;
}

/** 右键二合一（Windows conhost 惯例）：有选中=复制并清选，无选中=粘贴。 */
function clipboardContextMenu(terminal: Terminal, ev: MouseEvent): void {
  ev.preventDefault();
  ev.stopPropagation();
  if (!copySelection(terminal)) pasteClipboard(terminal);
}

export function TerminalTab({
  theme,
  workspaceKey,
  instanceKey,
  profileId,
  active,
  panelVisible = true,
  onLabel,
  onExit,
}: Props) {
  const { invoke, onDesktopEvent, t } = useWorkbenchHost();
  const hostEl = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const idRef = useRef<string | null>(null);
  const [failure, setFailure] = useState<{ error: string; hint: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** Latest parent callbacks: they are inline closures upstream (new identity every render), so the
   *  mount effect below must not list them as deps — that restarted the PTY on every parent render. */
  const hostCbs = useRef({ onLabel, onExit, t });
  useEffect(() => {
    hostCbs.current = { onLabel, onExit, t };
  });

  const retry = useCallback(() => {
    setFailure(null);
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    const element = hostEl.current;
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
    terminal.attachCustomKeyEventHandler((ev) => clipboardKeyHandler(terminal, fitAddon, ev));
    // OSC 0/2 标题跟随：cd 进项目、跑 vim/docker 时 tab 标签显示 shell 上报的标题。
    terminal.onTitleChange((title) => {
      if (title.trim()) hostCbs.current.onLabel(title.trim());
    });
    terminal.open(element);
    term.current = terminal;
    fit.current = fitAddon;

    let disposed = false;
    let createStarted = false;

    const offData = onDesktopEvent((ev) => {
      const id = idRef.current;
      if (!id) return;
      if (ev.type === "terminal:data" && ev.id === id) terminal.write(ev.data);
      else if (ev.type === "terminal:exit" && ev.id === id) {
        terminal.writeln(`\r\n\u001b[90m${t("terminal.exited", { code: ev.exitCode })}\u001b[0m`);
        idRef.current = null;
        hostCbs.current.onExit();
      }
    });

    terminal.onData((data) => {
      if (idRef.current) void invoke("terminal:write", { id: idRef.current, data });
    });

    const startPty = async () => {
      if (disposed || createStarted || !panelVisible) return;
      createStarted = true;
      await waitForNonZeroLayout(element);
      if (disposed) return;
      fitTerminal(fitAddon, terminal, invoke, null);
      void invoke("terminal:create", { cols: terminal.cols, rows: terminal.rows, profileId }).then(
        (raw) => {
          const res = raw as TerminalCreateOk | TerminalCreateFail;
          if (disposed) {
            if (res.ok) void invoke("terminal:kill", { id: res.id });
            return;
          }
          if (!res.ok) {
            setFailure({ error: res.error, hint: res.hint });
            return;
          }
          idRef.current = res.id;
          hostCbs.current.onLabel(res.shell);
          fitTerminal(fitAddon, terminal, invoke, res.id);
        },
        (e: unknown) => {
          if (!disposed) setFailure({ error: e instanceof Error ? e.message : String(e), hint: "" });
        },
      );
    };

    void startPty();

    const observer = new ResizeObserver(() => {
      if (!active || !panelVisible) return;
      fitTerminal(fitAddon, terminal, invoke, idRef.current);
    });
    observer.observe(element);

    return () => {
      disposed = true;
      observer.disconnect();
      offData();
      if (idRef.current) void invoke("terminal:kill", { id: idRef.current });
      idRef.current = null;
      terminal.dispose();
      term.current = null;
      fit.current = null;
    };
  }, [workspaceKey, instanceKey, profileId, attempt, invoke, onDesktopEvent, t, panelVisible]);

  useEffect(() => {
    const terminal = term.current;
    const fitAddon = fit.current;
    const element = hostEl.current;
    if (!terminal || !fitAddon || !element || !active || !panelVisible) return;
    void waitForNonZeroLayout(element).then(() => {
      fitTerminal(fitAddon, terminal, invoke, idRef.current);
      terminal.focus();
    });
  }, [active, panelVisible, invoke]);

  useEffect(() => {
    const terminal = term.current;
    if (terminal) terminal.options.theme = theme === "dark" ? DARK : LIGHT;
  }, [theme]);

  if (failure) {
    return (
      <div className={`nd-terminal-error ${active ? "" : "hidden"}`}>
        <div>{t("terminal.unavailable", { error: failure.error })}</div>
        {failure.hint !== "" && (
          <div>
            {t("terminal.hint", { hint: "" })}
            <code>{failure.hint}</code>
          </div>
        )}
        <div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={retry}>
            {t("terminal.retry")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`nd-terminal ${active ? "" : "hidden"}`}
      ref={hostEl}
      aria-hidden={!active}
      onPointerDown={() => term.current?.focus()}
      onContextMenu={(ev) => {
        if (term.current) clipboardContextMenu(term.current, ev.nativeEvent);
      }}
    />
  );
}
