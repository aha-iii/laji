/**
 * terminal 皮肤 · 原型级内容区（第二阶段换骨）。
 *
 * 版式与交互完全对齐 docs/prototypes/laji-terminal-steps-events.html：
 *   round 头 + `❯ 用户行` + `[mark][cat 78px][text][dur]` 密排行
 *   + think `│` 斜体内容体 / explore 命中 / write diff / shell 输出
 *   + TASKS 渐进打勾盒（run.todos 快照）
 *   + PERMISSION 内联审批（允许 / 拒绝，真 IPC）
 *   + AWAITING INPUT 提问盒（点选回写，真 IPC）
 *   + PLAN / MODE 盒（批准 / 拒绝）
 *   + subagent `┌` 嵌套行（点击开详情）
 *   + 内容体收起/展开只走行首 ▸/▾（点击行切换），无额外汇总行
 *
 * 数据源 = SessionViewProps（与 ChatView 同一份），交互 = onApprove /
 * onDecideQuestions / onDecidePlan / onDecideModeSwitch / onSend 等既有回调，
 * 不新增 IPC。
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AUTO_MODEL_ID, type RunView, type ToolItem } from "@laji/client-core/shared/model";
import { activeRun } from "@laji/client-core/shared/reducer";
import { composePrompt, isImagePath, mentionAtCursor, partitionAttachmentPaths, partitionExplicitPathsForDisplay } from "@laji/client-core/shared/prompt";
import { openFilePathMenu } from "@laji/ui/components/FilePathMenuBus";
import { InlineImageCard } from "@laji/ui/components/InlineImageCard";
import { deriveLiveRunAction, type RunLiveAction } from "@laji/ui/run-activity";
import { formatDateTime } from "@laji/ui/format";
import { ComposerAttachments } from "@laji/ui/components/ComposerAttachments";
import { MentionPicker } from "@laji/ui/components/MentionPicker";
import { dataTransferFiles } from "@laji/ui/paste-attach";
import { useMentionSearch, useMentionSelection } from "@laji/ui/useMentionSearch";
import type { SessionViewProps } from "@laji/ui/session-view-types";
import { pushNotification } from "../../notify";
import {
  composerBusyBehavior,
  composerSessionWentIdle,
  nextQueuedForSession,
  queuePreviewText,
  readComposerQueue,
  shiftComposerQueue,
  useComposerQueue,
  type QueuedComposerPayload,
} from "@laji/ui/composer-queue";
import { TtyMotd } from "./TtyMotd";

/** 内容体最多渲染这么多行，超出折叠为「… 还有 N 行」。 */
const MAX_LINES = 80;

type Cat = "think" | "explore" | "tool" | "shell" | "write" | "mcp" | "plan" | "todos" | "subagents" | "skill" | "mcp-conn" | "memory" | "mode" | "next" | "questions" | "pause" | "files" | "compact" | "danger" | "general";

const CAT_LABEL: Record<Cat, string> = {
  think: "think", explore: "explore", tool: "tool", shell: "shell", write: "write",
  mcp: "mcp", plan: "plan", todos: "todos", subagents: "subagents", skill: "skill",
  "mcp-conn": "mcp", memory: "memory", mode: "mode", next: "next",
  questions: "questions", pause: "pause", files: "files", compact: "compact",
  danger: "danger", general: "note",
};

interface Line {
  cls: "thinkline" | "codeline" | "diffadd" | "diffdel" | "shout" | "dim" | "bad";
  t: string;
  /** codeline 的行号列（右对齐 44px）。 */
  no?: string;
  /** 行对应的工作区文件：设置后该行可左键打开、右键弹文件菜单（与默认皮肤一致）。 */
  path?: string;
}

function lines(text: string, cls: Line["cls"], max = MAX_LINES): Line[] {
  const out = (text ?? "").split("\n").filter((l) => l.trim().length > 0).map((t) => ({ cls, t }));
  return out.length > max ? [...out.slice(0, max), { cls: "dim", t: `… 还有 ${out.length - max} 行` }] : out;
}

function firstLine(text: string, max = 110): string {
  const l = (text ?? "").trim().split("\n", 1)[0] ?? "";
  return l.length > max ? `${l.slice(0, max)}…` : l;
}

/* ---------- 轻量 markdown 渲染（terminal 风，结论/assistant 文本专用） ---------- */

/** 行内标记：**粗体** / __粗体__ / `代码` / [链接](url) → spans。 */
function mdInline(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0;
  let i = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    const k = `${keyPrefix}-${i++}`;
    if (tok.startsWith("**") || tok.startsWith("__")) {
      out.push(<strong key={k} className="tty-md-b">{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith("`")) {
      out.push(<code key={k} className="tty-md-c">{tok.slice(1, -1)}</code>);
    } else {
      const mm = /\[([^\]]+)\]\(([^)\s]+)\)/.exec(tok);
      out.push(
        mm
          ? <a key={k} className="tty-md-a" href={mm[2]} title={mm[2]} target="_blank" rel="noreferrer">{mm[1]}</a>
          : tok,
      );
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const isTableSep = (l: string) => /^\|[\s:|-]+\|?$/.test(l.trim());
const parseTableRow = (l: string) =>
  l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

/** 块级：标题/分隔线/引用/列表/围栏代码/表格/段落。超出 max 块截断。 */
function renderMd(src: string, max = 200): ReactNode[] {
  const raw = (src ?? "").split("\n");
  const out: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < raw.length && key < max) {
    const t = raw[i]!.trim();
    if (!t) { i++; continue; }
    if (/^```/.test(t)) {
      const buf: string[] = [];
      i++;
      while (i < raw.length && !/^```/.test(raw[i]!.trim())) { buf.push(raw[i]!); i++; }
      i++;
      out.push(<pre key={key++} className="tty-md-pre">{buf.join("\n")}</pre>);
      continue;
    }
    if (/^\|.*\|/.test(t) && i + 1 < raw.length && isTableSep(raw[i + 1]!)) {
      const head = parseTableRow(t);
      i += 2;
      const rows: string[][] = [];
      while (i < raw.length && /^\|/.test(raw[i]!.trim())) { rows.push(parseTableRow(raw[i]!)); i++; }
      const k = key++;
      out.push(
        <div key={k} className="tty-md-tbl">
          <div className="tty-md-tr tty-md-tr--head">
            {head.map((c, ci) => <div key={ci} className="tty-md-th">{mdInline(c, `h${k}-${ci}`)}</div>)}
          </div>
          {rows.map((r, ri) => (
            <div key={ri} className="tty-md-tr">
              {head.map((_, ci) => <div key={ci} className="tty-md-td">{mdInline(r[ci] ?? "", `c${k}-${ri}-${ci}`)}</div>)}
            </div>
          ))}
        </div>,
      );
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { out.push(<div key={key++} className="tty-md-hr" />); i++; continue; }
    const hm = /^(#{1,6})\s+(.*)$/.exec(t);
    if (hm) {
      out.push(<div key={key++} className={`tty-md-h tty-md-h--${hm[1]!.length}`}>{mdInline(hm[2]!, `hh${key}`)}</div>);
      i++; continue;
    }
    if (/^>\s?/.test(t)) {
      out.push(<div key={key++} className="tty-md-q">{mdInline(t.replace(/^>\s?/, ""), `q${key}`)}</div>);
      i++; continue;
    }
    const um = /^[-*•]\s+(.*)$/.exec(t);
    if (um) {
      out.push(<div key={key++} className="tty-md-li"><span className="tty-md-li__mk">·</span>{mdInline(um[1]!, `u${key}`)}</div>);
      i++; continue;
    }
    const om = /^(\d+)[.、)]\s*(.*)$/.exec(t);
    if (om) {
      out.push(<div key={key++} className="tty-md-li"><span className="tty-md-li__mk">{om[1]}.</span>{mdInline(om[2]!, `o${key}`)}</div>);
      i++; continue;
    }
    out.push(<div key={key++} className="tty-md-p">{mdInline(t, `p${key}`)}</div>);
    i++;
  }
  if (i < raw.length) {
    const rest = raw.slice(i).filter((l) => l.trim().length > 0).length;
    out.push(<div key="more" className="tty-md-more">… 还有 {rest} 行</div>);
  }
  return out;
}

function parseArgs(json: string): Record<string, unknown> {
  try {
    const v = JSON.parse(json);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function argStr(args: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function fmtSecs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
}

/** 工具名 → 原型 cat。 */
function classifyTool(toolName: string): Cat {
  const n = toolName.toLowerCase();
  if (/(shell|run_command|bash|cmd|exec|terminal)/.test(n)) return "shell";
  if (/(write|edit|apply_?patch|create_file|replace)/.test(n)) return "write";
  if (n.startsWith("mcp__") || n.includes(".") || /mcp/.test(n)) return "mcp";
  if (/(grep|search|glob|find|read|list|explore|ls\b)/.test(n)) return "explore";
  return "tool";
}

/** patch 类 write 工具没带 file_path 时，从 patch/diff/输出文本里抠目标路径。 */
function patchPath(text: string): string {
  if (!text) return "";
  const m1 = /\*\*\*\s*(?:Update|Add|Delete|Move to) File:\s*(\S+)/.exec(text);
  if (m1) return m1[1]!;
  const m2 = /^\+\+\+\s+b?\/?(.+)$/m.exec(text);
  if (m2) return m2[1]!.trim();
  const m3 = /op \d+ \(([^)]+)\)/.exec(text);
  if (m3) return m3[1]!;
  return "";
}

function toolTitle(it: ToolItem): string {
  const args = parseArgs(it.argumentsJson);
  switch (classifyTool(it.toolName)) {
    case "shell": {
      const cmd = argStr(args, ["command", "cmd", "script", "args"]);
      return cmd ? `$ ${firstLine(cmd, 90)}` : prettyToolName(it.toolName);
    }
    case "write": {
      // patch 类工具参数里没有 file_path，路径要从 patch/diff/输出文本里抠。
      const p =
        argStr(args, ["file_path", "path", "file", "target_file"]) ||
        patchPath(`${it.writePreview ?? ""}\n${it.argumentsJson ?? ""}\n${it.output ?? ""}`);
      return p ? `编辑文件 ${firstLine(p, 80)}` : "编辑文件";
    }
    case "mcp": {
      const label = it.toolName.replace(/^mcp__/, "").replace(/__/g, " · ").replace(/\./g, " · ");
      const q = argStr(args, ["query", "q", "entity", "table"]);
      return q ? `${label} · ${firstLine(q, 40)}` : label;
    }
    case "explore": {
      const q = argStr(args, ["pattern", "query", "q", "path", "file_path", "glob"]);
      return q ? `已探索 ${firstLine(q, 60)}` : "已探索";
    }
    default: {
      const name = prettyToolName(it.toolName);
      const arg = firstLine(it.argumentsJson, 40);
      return arg ? `${name} ${arg}` : name;
    }
  }
}

function toolLines(it: ToolItem): Line[] {
  switch (classifyTool(it.toolName)) {
    case "shell": {
      // 对齐默认皮肤：输出全量渲染进限高滚筒，不再截 80 行 + 「还有 N 行」尾巴。
      const out = lines(it.output, "dim", Infinity);
      const last = out[out.length - 1];
      if (last && /(passed|succeeded|✓|exit 0)/i.test(last.t)) last.cls = "shout";
      if (it.state === "failed" && last) last.cls = "bad";
      return out;
    }
    case "write": {
      const preview = it.writePreview?.trim();
      if (preview) {
        return preview.split("\n").slice(0, MAX_LINES).map((t) => ({
          // diff 结构行（---/+++/@@）不是增删内容，不染红绿。
          cls: /^(---|\+\+\+|@@)/.test(t) ? "dim" : t.startsWith("+") ? "diffadd" : t.startsWith("-") ? "diffdel" : "dim",
          t,
        }));
      }
      return lines(it.output, "dim", 8);
    }
    case "mcp": {
      const req = firstLine(it.argumentsJson, 90);
      const res = firstLine(it.output, 90);
      const out: Line[] = [{ cls: "codeline", t: `→ ${prettyToolName(it.toolName)}(${req})` }];
      if (res) out.push({ cls: it.state === "failed" ? "bad" : "codeline", t: `← ${it.state === "ok" ? "200" : "ERR"} ${res}` });
      return out;
    }
    default:
      return lines(it.output, "codeline");
  }
}

/* ---------- 小组件 ---------- */

/** 运行中行：braille 转轮 + 实时秒表。 */
function LiveDur({ fromMs }: { fromMs: number }) {
  const [, force] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => force((n) => n + 1), 100);
    return () => window.clearInterval(t);
  }, []);
  return <span className="tty-tr__dur">{fmtSecs(Date.now() - fromMs)}</span>;
}

interface RowProps {
  cat: Cat;
  title: string;
  state: "run" | "done" | "warn" | "bad";
  dur?: string;
  fromMs?: number;
  lines?: Line[];
  live: boolean;
  expanded: boolean;
  onToggle(): void;
  onTitleClick?(): void;
  titleClickable?: boolean;
  /** 标题对应的文件路径：右键弹文件菜单（左键开文件走 onTitleClick）。 */
  titlePath?: string;
  /** 内容体文件行的左键打开动作（右键统一走 FilePathMenuBus）。 */
  onOpenPath?(path: string): void;
  /** live 行专用的「运行中收起」标记：live 时 open = !liveHidden（不再被 live 强制展开）。 */
  liveHidden?: boolean;
  /** 内容体限高滚动（对齐默认皮肤 shell 输出：全量渲染 + max-height + 自动滚底）。 */
  scroll?: boolean;
}

/** 原型 `.tr`：[mark 16px][cat 78px][text flex][dur right] + 可折叠内容体。 */
function Tr({ cat, title, state, dur, fromMs, lines: body, live, expanded, onToggle, onTitleClick, titleClickable, titlePath, onOpenPath, liveHidden, scroll }: RowProps) {
  const hasBody = !!body && body.length > 0;
  const open = live ? !liveHidden : expanded;
  const scrollRef = useRef<HTMLDivElement>(null);
  // live 期间输出一更新就把滚筒钉到底部（与默认皮肤 ShellRunCard 同款行为）。
  useEffect(() => {
    if (!live || !scroll) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [body, live, scroll, open]);
  // 滚轮在滚筒内部消费，到顶/到底再链回会话滚动（对齐默认皮肤 trapOutputWheel）。
  const trapWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (el.scrollHeight <= el.clientHeight) return;
    const atTop = el.scrollTop <= 0;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    if ((atTop && e.deltaY < 0) || (atBottom && e.deltaY > 0)) return;
    e.stopPropagation();
  };
  const menuAt = (e: React.MouseEvent, path: string) => {
    e.preventDefault();
    e.stopPropagation();
    openFilePathMenu(path, e.clientX, e.clientY);
  };
  return (
    <>
      <div
        className={`tty-tr is-${state}${hasBody ? " has-body" : ""}`}
        onClick={hasBody ? onToggle : undefined}
      >
        {/* live 行：展开时转轮、被收起时 ▸（运行感由 dur 列的 LiveDur 秒表承担） */}
        <span className="tty-tr__mark">{live ? (open ? <span className="tty-spin" /> : "▸") : hasBody ? (open ? "▾" : "▸") : "·"}</span>
        <span className={`tty-tr__cat tty-tr__cat--${cat}`}>{CAT_LABEL[cat]}</span>
        <span
          className={`tty-tr__tx${titleClickable ? " tty-tr__tx--link" : ""}`}
          onClick={titleClickable ? onTitleClick : undefined}
          onContextMenu={titlePath ? (e) => menuAt(e, titlePath) : undefined}
          title={titleClickable ? "打开" : undefined}
        >
          {title}
        </span>
        {live && fromMs ? <LiveDur fromMs={fromMs} /> : dur ? <span className="tty-tr__dur">{dur}</span> : null}
      </div>
      {hasBody && open ? (
        <div className="tty-cbox">
          <div
            ref={scroll ? scrollRef : undefined}
            className={scroll ? "tty-cbox__scroll" : undefined}
            onWheel={scroll ? trapWheel : undefined}
          >
            {body.map((ln, i) => (
              <div
                key={i}
                className={`tty-ln tty-ln--${ln.cls}${ln.path ? " has-file" : ""}`}
                title={ln.path ?? undefined}
                onClick={ln.path && onOpenPath ? () => onOpenPath(ln.path!) : undefined}
                onContextMenu={ln.path ? (e) => menuAt(e, ln.path!) : undefined}
              >
                {ln.no ? <span className="tty-ln__no">{ln.no}</span> : null}
                {ln.t}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </>
  );
}

/** TASKS 渐进打勾盒（run.todos 全量快照 → ☐ ◐ ☑）。 */
function TodosBox({ todos }: { todos: { content: string; status: string }[] }) {
  if (todos.length === 0) return null;
  const done = todos.filter((t) => t.status === "completed").length;
  const running = todos.some((t) => t.status === "in_progress");
  return (
    <div className="tty-box">
      <div className="tty-box__hd">
        <span>TASKS</span>
        <span>
          {done}/{todos.length}
          {running ? " · 1 running" : ""}
        </span>
      </div>
      {todos.map((t, i) => (
        <div key={i} className={`tty-trow is-${t.status}`}>
          <span className="tty-trow__ch">{t.status === "completed" ? "☑" : t.status === "in_progress" ? "◐" : t.status === "cancelled" ? "⊘" : "☐"}</span>
          <span>{t.content}</span>
        </div>
      ))}
    </div>
  );
}

/** 内部工具名 → 流内短名（对齐 CAT_LABEL 小写英文风格）。 */
const TOOL_LABEL: Record<string, string> = {
  run_terminal: "terminal", run_command: "terminal",
  write_file: "write", apply_patch: "write", edit_files: "write", edit_notebook: "write",
  delete_file: "delete", rename_file: "rename",
  read_file: "read", read_lints: "lint", read_tool_artifact: "artifact", fix_lints: "lint",
  glob: "glob", grep: "grep", list_dir: "list", repomap: "repomap", lsp_symbol: "lsp",
  web_search: "web", web_fetch: "fetch", generate_image: "image",
  spawn_subagent: "subagent", send_subagent: "subagent", async_subagent: "subagent",
  resume_subagent: "subagent", wait_subagent: "subagent", cancel_subagent: "subagent",
  list_subagents: "subagents",
  update_todos: "todos", ask_questions: "ask", switch_mode: "mode",
  remember: "memory", correct_memory: "memory", forget_memory: "memory",
  browser_navigate: "browser", browser_click: "browser", browser_type: "browser", browser_snapshot: "browser",
};

function prettyToolName(n: string): string {
  if (!n) return "";
  if (n.startsWith("builtin:")) {
    const bare = n.slice("builtin:".length);
    return TOOL_LABEL[bare] ?? bare;
  }
  if (n.startsWith("mcp__")) {
    return n.replace(/^mcp__/, "").replace(/__/g, " · ").replace(/\./g, " · ");
  }
  return n;
}

/** PERMISSION 内联审批盒。 */
function ApprovalBox({ runId, callId, toolName, reason, decided, onApprove }: {
  runId: string; callId: string; toolName: string; reason: string;
  decided: "pending" | "allowed" | "denied";
  onApprove: SessionViewProps["onApprove"];
}) {
  return (
    <div className={`tty-box tty-box--warn is-${decided}`}>
      <div className="tty-box__hd">
        <span>PERMISSION</span>
        {decided === "pending" ? <span>awaiting</span> : null}
      </div>
      <div className="tty-box__body" title={toolName}>{prettyToolName(toolName)}{reason ? ` — ${reason}` : ""}</div>
      {decided === "pending" ? (
        <div className="tty-box__actions">
          <button type="button" className="tty-btn tty-btn--y" onClick={() => onApprove(runId, callId, "allow")}>
            [ Y 允许 ]
          </button>
          <button type="button" className="tty-btn tty-btn--n" onClick={() => onApprove(runId, callId, "deny")}>
            [ N 拒绝 ]
          </button>
        </div>
      ) : (
        <div className="tty-box__actions">
          <span className={decided === "allowed" ? "tty-ok" : "tty-bad"}>
            {decided === "allowed" ? "✓ 已允许" : "✕ 已拒绝"}
          </span>
        </div>
      )}
    </div>
  );
}

/** AWAITING INPUT 提问盒（多步 questions 逐盒渲染）。 */
function QuestionBox({ runId, callId, prompt, options, allowCustom, answered, onDecide }: {
  runId: string; callId: string; prompt: string;
  options: { id: string; label: string }[]; allowCustom: boolean;
  answered: string | null;
  onDecide: SessionViewProps["onDecideQuestions"];
}) {
  const [custom, setCustom] = useState("");
  return (
    <div className="tty-box tty-box--ask">
      <div className="tty-box__hd">
        <span>AWAITING INPUT</span>
      </div>
      <div className="tty-box__body">{prompt}</div>
      {answered !== null ? (
        <div className="tty-box__actions">
          <span className="tty-ok">❯ 选择：{answered}</span>
        </div>
      ) : (
        <>
          <div className="tty-box__opts">
            {options.map((o, i) => (
              <button key={o.id} type="button" className="tty-opt" onClick={() => onDecide(runId, callId, "answer", o.label)}>
                {i + 1}. {o.label}
              </button>
            ))}
          </div>
          {allowCustom ? (
            <div className="tty-box__custom">
              <span className="tty-pr">❯</span>
              <input
                value={custom}
                placeholder="自定义回答，回车提交"
                onChange={(e) => setCustom(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && custom.trim()) onDecide(runId, callId, "answer", custom.trim());
                }}
              />
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

/** PLAN 盒。 */
function PlanBox({ runId, callId, planMarkdown, decision, onDecide }: {
  runId: string; callId: string; planMarkdown: string;
  decision: string;
  onDecide: SessionViewProps["onDecidePlan"];
}) {
  const items = planMarkdown.split("\n").filter((l) => l.trim()).slice(0, 12);
  const done = decision === "approved";
  return (
    <div className={`tty-box is-${decision === "pending" ? "warn" : done ? "ok" : "bad"}`}>
      <div className="tty-box__hd">
        <span>PLAN</span>
        <span>{decision === "pending" ? "awaiting" : decision}</span>
      </div>
      {items.map((l, i) => (
        <div key={i} className={`tty-trow${done ? " is-completed" : ""}`}>
          <span className="tty-trow__ch">{done ? "[✓]" : "[ ]"}</span>
          <span>{l.replace(/^[-*\d.\s]+/, "").slice(0, 110)}</span>
        </div>
      ))}
      {decision === "pending" ? (
        <div className="tty-box__actions">
          <button type="button" className="tty-btn tty-btn--y" onClick={() => onDecide(runId, callId, "approve", planMarkdown)}>
            [ 批准执行 ]
          </button>
          <button type="button" className="tty-btn tty-btn--n" onClick={() => onDecide(runId, callId, "reject", planMarkdown)}>
            [ 拒绝 ]
          </button>
        </div>
      ) : null}
    </div>
  );
}

/* ---------- 单个 run（= 一轮 round）---------- */

/** 紧凑 token 格式：5359630 → 5.36M，71166 → 71.2k（与状态栏同款）。 */
function fmtTok(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** 墙钟：53s / 13m11s。 */
function fmtWall(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/** 过程类事件：ROUND 头「收起过程」要藏的部分（交互盒/结论保留）。 */
const PROCESS_KINDS = new Set([
  "reasoning", "tool", "subagent", "filesChanged", "memoryWritten",
  "todoStarted", "todoFinished", "contextCompacted", "checkpointRestored",
  "modelFallback", "budgetLimit", "mcpConnectorExcluded", "mediaRejected", "modeSwitch",
]);

function RunBlock({ run, index, props, expandedIds, toggle, liveHiddenIds, toggleLiveHidden, folded, onToggleFold }: {
  run: RunView;
  index: number;
  props: SessionViewProps;
  expandedIds: Set<string>;
  toggle(id: string): void;
  /** 运行中（live）行的收起集合：live 行默认展开，点行切换，与 expandedIds 互不干扰。 */
  liveHiddenIds: Set<string>;
  toggleLiveHidden(id: string): void;
  folded: boolean;
  onToggleFold(): void;
}) {
  const live = run.status === "executing" || run.status === "awaiting";
  const openChangedPath = (path: string) => props.onOpenFile(path, undefined, undefined, "diff");
  // 用户行附件：默认皮肤的 user-msg 渲染 InlineImageCard + UserFileChip，终端皮肤此前只画
  // run.prompt，粘贴图/拖入文件在时间线上不可见。同一份 run.explicitPaths 在这里补齐：
  // 图片有预览加载器 → 缩略图；否则退化成 chip 与文件一起列路径。
  const { filePaths: attPaths } = partitionExplicitPathsForDisplay(run.explicitPaths);
  const attImages = attPaths.filter(isImagePath);
  const attFiles = attPaths.filter((p) => !isImagePath(p));
  const attImageThumbs = props.loadAttachmentPreview ? attImages : [];
  const attChips = props.loadAttachmentPreview ? attFiles : [...attImages, ...attFiles];
  const openAttachment = props.onOpenAttachment;
  const processCount = run.items.filter((it) => PROCESS_KINDS.has(it.kind)).length;
  const foldable = processCount > 0 && !live;
  const isFolded = foldable && folded;
  // 收起：过程事件整体隐藏；待审批/待决策的交互盒例外（tool 带审批、pending 的 modeSwitch）。
  const shown = isFolded
    ? run.items.filter(
        (it) =>
          !PROCESS_KINDS.has(it.kind) ||
          (it.kind === "tool" && it.approval) ||
          (it.kind === "modeSwitch" && it.decision === "pending"),
      )
    : run.items;
  const nodes: ReactNode[] = [];

  // todos 数据：优先 run.todos 快照（当轮运行中实时更新）；历史回合快照可能为空，
  // 则从 todoStarted/todoFinished 事件按内容重建最终状态。
  const todosState = new Map<string, string>();
  run.items.forEach((it) => {
    if (it.kind === "todoStarted") todosState.set(it.content, "in_progress");
    else if (it.kind === "todoFinished") todosState.set(it.content, it.status);
  });
  const todosList =
    run.todos.length > 0
      ? run.todos.map((t) => ({ content: t.content, status: t.status }))
      : [...todosState].map(([content, status]) => ({ content, status }));

  // todos 盒锚定在第一条 todo 行前；没有 todo 行时（live 中途才有快照）挂在末尾。
  const todosAnchor = shown.findIndex((it) => it.kind === "todoStarted" || it.kind === "todoFinished");
  const todosBox = <TodosBox todos={todosList} />;
  // 阶段线：编号取任务在 TASKS 清单里的真实位置（事件序号≠清单序号，模型会跳步）
  let taskSeq = 0;
  const startedTodos = new Set<string>();

  shown.forEach((it, idx) => {
    if (todosAnchor === idx) nodes.push(<div key={`todos-${it.id}`}>{todosBox}</div>);
    switch (it.kind) {
      case "reasoning": {
        const next = shown[idx + 1];
        const fin = next?.kind === "reasoningFinished" ? next : undefined;
        const isLive = !fin && live;
        const dur = fin ? fmtSecs(fin.endedAtMs - (it.startedAtMs ?? fin.endedAtMs)) : undefined;
        nodes.push(
          <Tr
            key={it.id}
            cat="think"
            title={isLive ? "思考中" : `思考 ${dur ?? ""}`.trim()}
            state={isLive ? "run" : "done"}
            dur={dur}
            live={isLive}
            lines={lines(it.text, "thinkline")}
            expanded={expandedIds.has(it.id)}
            liveHidden={liveHiddenIds.has(it.id)}
            onToggle={isLive ? () => toggleLiveHidden(it.id) : () => toggle(it.id)}
          />,
        );
        break;
      }
      case "tool": {
        // update_todos / ask_questions 不渲染原始 tool 行：状态由 TASKS 盒 / AWAITING INPUT 盒表达
        if (/update_todos|ask_questions/i.test(it.toolName)) break;
        const cat = classifyTool(it.toolName);
        const isLive = it.state === "running";
        const awaiting = it.state === "awaiting";
        const body = toolLines(it);
        const title = toolTitle(it);
        const dur = it.state === "ok" ? fmtSecs(it.durationMs) : it.state === "failed" ? "failed" : undefined;
        const path = argStr(parseArgs(it.argumentsJson), ["file_path", "path", "file"]);
        nodes.push(
          <Tr
            key={it.id}
            cat={cat}
            title={title}
            state={isLive ? "run" : awaiting ? "warn" : it.state === "failed" ? "bad" : "done"}
            dur={dur}
            fromMs={isLive ? it.startedAtMs : undefined}
            live={isLive}
            lines={body}
            scroll={cat === "shell"}
            expanded={expandedIds.has(it.id)}
            liveHidden={liveHiddenIds.has(it.id)}
            onToggle={isLive ? () => toggleLiveHidden(it.id) : () => toggle(it.id)}
            titleClickable={!!path && !!props.onOpenFile}
            onTitleClick={path ? () => props.onOpenFile(path) : undefined}
            titlePath={path || undefined}
          />,
        );
        if (it.approval) {
          nodes.push(
            <ApprovalBox
              key={`${it.id}-ap`}
              runId={run.runId}
              callId={it.approval.callId}
              toolName={it.approval.toolName}
              reason={firstLine(it.approval.reason, 90)}
              decided={it.approval.decision}
              onApprove={props.onApprove}
            />,
          );
        }
        break;
      }
      case "approval":
        nodes.push(
          <ApprovalBox
            key={it.id}
            runId={run.runId}
            callId={it.approval.callId}
            toolName={it.approval.toolName}
            reason={firstLine(it.approval.reason, 90)}
            decided={it.approval.decision}
            onApprove={props.onApprove}
          />,
        );
        break;
      case "questions":
        (it.steps && it.steps.length > 0 ? it.steps : [{ prompt: it.prompt, options: it.options, allowCustom: it.allowCustom, customOptionId: it.customOptionId }]).forEach((step, si) => {
          nodes.push(
            <QuestionBox
              key={`${it.id}-${si}`}
              runId={run.runId}
              callId={it.callId}
              prompt={step.prompt}
              options={step.options}
              allowCustom={step.allowCustom}
              answered={it.decision === "answered" ? it.answer : null}
              onDecide={props.onDecideQuestions ?? (() => {})}
            />,
          );
        });
        break;
      case "plan":
        nodes.push(
          <PlanBox
            key={it.id}
            runId={run.runId}
            callId={it.callId}
            planMarkdown={it.planMarkdown}
            decision={it.decision}
            onDecide={props.onDecidePlan}
          />,
        );
        break;
      case "modeSwitch":
        nodes.push(
          <Tr key={it.id} cat="mode" title={`请求切换模式 → ${it.targetMode}`} state={it.decision === "pending" ? "warn" : "done"} dur={undefined} live={false}
            lines={it.reason ? [{ cls: "thinkline", t: it.reason }] : undefined}
            expanded={expandedIds.has(it.id)} onToggle={() => toggle(it.id)} />,
        );
        if (it.decision === "pending") {
          nodes.push(
            <div key={`${it.id}-mode`} className="tty-box tty-box--warn">
              <div className="tty-box__hd"><span>MODE SWITCH</span><span>awaiting</span></div>
              <div className="tty-box__actions">
                <button type="button" className="tty-btn tty-btn--y" onClick={() => props.onDecideModeSwitch?.(run.runId, it.callId, "approve")}>[ 批准 ]</button>
                <button type="button" className="tty-btn tty-btn--n" onClick={() => props.onDecideModeSwitch?.(run.runId, it.callId, "reject")}>[ 拒绝 ]</button>
              </div>
            </div>,
          );
        }
        break;
      case "subagent":
        nodes.push(
          <div key={it.id} className="tty-nest">
            <div
              className={`tty-nrow${it.status === "executing" ? " is-run" : ""}`}
              onClick={() => props.onOpenSubagentRun(it.childRunId)}
              role="button"
            >
              <span className="tty-nrow__ag">┌ {it.subagentKind || "agent"}</span>
              <span className="tty-nrow__nt">{firstLine(it.task, 80)}</span>
              <span className={`tty-tr__dur ${it.status === "executing" ? "tty-warn" : ""}`}>{it.status === "executing" ? "running" : it.status}</span>
            </div>
            {it.summaryLen > 0 ? <div className="tty-nrow"><span className="tty-nrow__ag">│</span><span className="tty-nrow__nt">结论 {it.summaryLen}B — 点击查看详情</span></div> : null}
          </div>,
        );
        break;
      case "assistant":
        nodes.push(
          <div key={it.id} className="tty-answer tty-md">{renderMd(it.text, 200)}</div>,
        );
        break;
      case "filesChanged":
        nodes.push(
          <Tr
            key={it.id}
            cat="files"
            title={`文件变更 × ${it.files.length}`}
            state="done"
            live={false}
            lines={it.files.map((f) => ({
              cls: f.kind === "deleted" ? "diffdel" : "codeline",
              t: `${f.kind === "renamed" && f.previousPath ? `${f.previousPath} → ` : ""}${f.path}`,
              no: `+${f.addedLines} −${f.removedLines}`,
              path: f.path,
            }))}
            expanded={expandedIds.has(it.id)}
            onToggle={() => toggle(it.id)}
            onOpenPath={openChangedPath}
          />,
        );
        break;
      case "memoryWritten":
        nodes.push(
          <Tr key={it.id} cat="memory" title={`记忆.${it.action} ${firstLine(it.note, 60)}`} state="done" live={false}
            lines={it.reason ? [{ cls: "thinkline", t: it.reason }] : undefined}
            expanded={expandedIds.has(it.id)} onToggle={() => toggle(it.id)} />,
        );
        break;
      case "error":
        nodes.push(
          <div key={it.id} className="tty-tr is-bad">
            <span className="tty-tr__mark">✕</span>
            <span className="tty-tr__cat tty-tr__cat--danger">danger</span>
            <span className="tty-tr__tx">{it.code} — {firstLine(it.message, 120)}</span>
          </div>,
        );
        break;
      case "todoStarted": {
        // todo 不做逐条流水行，而是当「阶段分隔线」：标记后续行归属于哪个任务。
        startedTodos.add(it.todoId);
        const inList = todosList.findIndex((t) => t.content === it.content);
        const seq = inList >= 0 ? inList + 1 : ++taskSeq;
        const st = todosState.get(it.content) ?? "in_progress";
        nodes.push(
          <div key={it.id} className="tty-phase">
            {`── TASK ${seq}/${todosList.length || seq} ${st === "completed" || st === "cancelled" ? "☑" : "◐"} · ${firstLine(it.content, 64)} ──`}
          </div>,
        );
        break;
      }
      case "todoFinished": {
        // 已出过开始线的：终态并入对应阶段线符号，不重复渲染。
        if (startedTodos.has(it.todoId)) break;
        // 整轮全跳步（没有任何真实阶段线）时不渲染补记：那只是 TASKS 盒的复读；
        // 只有存在真实阶段线时，补记才提供「相对位置」信息。
        if (startedTodos.size === 0) break;
        // 跳步任务（pending 直接翻终态，从未 start）：不知道工作发生在哪，只能在此刻补记。
        // 用弱化补记行而非阶段线——它不是真实边界，不能假装成「开始」。
        const inList = todosList.findIndex((t) => t.content === it.content);
        const seq = inList >= 0 ? inList + 1 : ++taskSeq;
        nodes.push(
          <div key={it.id} className="tty-phase tty-phase--note" title="模型未发开始事件（跳步完成），此行为完成时刻的补记，上方相邻段落即该任务的工作">
            {`✓ TASK ${seq}/${todosList.length || seq}（补记） · ${firstLine(it.content, 60)}`}
          </div>,
        );
        break;
      }
      case "contextCompacted":
        nodes.push(
          <Tr key={it.id} cat="compact" title={`上下文压缩 ${it.beforeTokens}→${it.afterTokens} tok`} state="done" live={false} expanded={false} onToggle={() => toggle(it.id)} />,
        );
        break;
      case "checkpointRestored":
        nodes.push(
          <Tr key={it.id} cat="general" title={`回滚 ${it.restored} 个文件${it.failed ? ` · ${it.failed} 失败` : ""}`} state={it.failed ? "bad" : "done"} live={false} expanded={false} onToggle={() => toggle(it.id)} />,
        );
        break;
      case "modelFallback":
        nodes.push(
          <Tr key={it.id} cat="general" title={`模型回退 ${it.fromModel || it.fromProfile} → ${it.toModel || it.toProfile}`} state="warn" live={false} expanded={false} onToggle={() => toggle(it.id)} />,
        );
        break;
      case "budgetLimit":
        nodes.push(
          <Tr key={it.id} cat="pause" title={`预算到顶 ${it.limitKind} ${it.used}/${it.max}`} state="warn" live={false} expanded={false} onToggle={() => toggle(it.id)} />,
        );
        break;
      case "mcpConnectorExcluded":
        nodes.push(
          <Tr key={it.id} cat="mcp-conn" title={`MCP 工具被排除 ${it.server} · ${it.toolName}`} state="warn" live={false}
            lines={it.reason ? [{ cls: "dim", t: it.reason }] : undefined}
            expanded={expandedIds.has(it.id)} onToggle={() => toggle(it.id)} />,
        );
        break;
      case "mediaRejected":
        nodes.push(
          <Tr key={it.id} cat="general" title={`附件被拒 ${firstLine(it.path, 50)}`} state="bad" live={false}
            lines={it.reason ? [{ cls: "dim", t: it.reason }] : undefined}
            expanded={expandedIds.has(it.id)} onToggle={() => toggle(it.id)} />,
        );
        break;
      case "queryRefined":
      case "intentRouted":
      case "toolResultPruned":
      case "event":
        break;
      default:
        break;
    }
  });

  if (todosAnchor === -1 && run.todos.length > 0 && !isFolded) nodes.push(<div key="todos-tail">{todosBox}</div>);
  if (isFolded) nodes.push(<div key="foldline" className="tty-foldline">… 过程 {processCount} 项已折叠 — 点 ROUND 头展开</div>);

  const m = run.metrics;
  const wall = m?.wallMs ?? (run.endedAtMs ? run.endedAtMs - run.createdAtMs : 0);
  const hasTok = !!m && (m.inputTokens > 0 || m.outputTokens > 0);
  // Auto 模式下用户选的是「智能路由」，不关心实际落到哪个 profile：标签固定显示 auto。
  const ttyProfile = m?.profile?.trim() ?? "";
  const mdl =
    run.modelId === AUTO_MODEL_ID || ttyProfile.startsWith("auto-") ? AUTO_MODEL_ID : ttyProfile || run.modelId || "";

  return (
    <div className="tty-round">
      <div
        className={`tty-round__hd${foldable ? " has-proc" : ""}`}
        title={foldable ? (isFolded ? "展开过程" : "收起过程") : undefined}
        onClick={foldable ? onToggleFold : undefined}
      >
        {"── "}
        {foldable ? <span className="tty-round__caret">{isFolded ? "▸" : "▾"}</span> : null}
        {` ROUND ${index + 1} · ${run.status.toUpperCase()} ──`}
      </div>
      {run.prompt ? (
        <div className="tty-userline">
          <span className="tty-pr">❯ </span>
          <span className="tty-userline__tx">{run.prompt}</span>
        </div>
      ) : null}
      {attImageThumbs.length > 0 ? (
        <div className="tty-user-atts">
          {attImageThumbs.map((p) => (
            <InlineImageCard
              key={p}
              path={p}
              variant="message"
              loadPreview={props.loadAttachmentPreview}
              onOpen={openAttachment ? () => openAttachment(p) : undefined}
            />
          ))}
        </div>
      ) : null}
      {attChips.length > 0 ? (
        <div className="tty-user-atts">
          {attChips.map((p) => (
            <button
              key={p}
              type="button"
              className="tty-att-chip"
              title={p}
              onClick={openAttachment ? () => openAttachment(p) : undefined}
            >
              <span className="tty-att-chip__mark">⎘</span>
              {p}
            </button>
          ))}
        </div>
      ) : null}
      {nodes}
      {/* 轮尾文件变更汇总：daemon 的 is_summary FilesChanged 进 run.changes（默认皮肤在 footer 渲染），
          终端皮肤在这里补一行可展开的汇总——这就是「跑完后最后的文件变更」。
          filesChanged 为空（没有写文件的轮）不渲染。 */}
      {run.changes && run.changes.files.length > 0 ? (
        <Tr
          key={`${run.runId}-changes`}
          cat="files"
          title={`文件变更 × ${run.changes.files.length}`}
          state="done"
          live={false}
          lines={run.changes.files.map((f) => ({
            cls: f.kind === "deleted" ? "diffdel" : f.kind === "created" ? "diffadd" : "codeline",
            t: `${f.kind === "renamed" && f.previousPath ? `${f.previousPath} → ` : ""}${f.path}`,
            no: `+${f.addedLines} −${f.removedLines}`,
            path: f.path,
          }))}
          expanded={expandedIds.has(`${run.runId}-changes`)}
          onToggle={() => toggle(`${run.runId}-changes`)}
          onOpenPath={openChangedPath}
        />
      ) : null}
      {!live && (hasTok || wall > 0) ? (
        <div
          className="tty-runbar"
          title={m ? `输入 ${m.inputTokens.toLocaleString()}（含缓存 ${m.cacheReadTokens.toLocaleString()}）· 输出 ${m.outputTokens.toLocaleString()} · ${fmtWall(wall)}` : undefined}
        >
          <span className="tty-runbar__lead">└─</span>
          {hasTok ? (
            <span className="tty-runbar__kv">
              <b>◇</b> ↑{fmtTok(m!.inputTokens)} ↓{fmtTok(m!.outputTokens)}
              {m!.cacheReadTokens > 0 ? ` · cache ${fmtTok(m!.cacheReadTokens)}` : ""}
            </span>
          ) : null}
          {mdl ? <span className="tty-runbar__kv tty-runbar__mdl">{mdl}</span> : null}
          {wall > 0 ? <span className="tty-runbar__kv">{fmtWall(wall)}</span> : null}
          {run.createdAtMs > 0 ? (
            <span className="tty-runbar__kv" title={`开始 ${formatDateTime(run.createdAtMs)}`}>
              {formatDateTime(run.createdAtMs)}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* ---------- 运行中尾行：流末尾「当前正在做什么」 ---------- */

/** phase → 本皮肤的 `[cat][text]` 密排行分类 + 文案。
 *  数据源与默认皮肤 `activity-stream-live-head` 完全同一份（`deriveLiveRunAction`），
 *  只是换版式；文案沿用本皮肤中文直写的习惯（与「文件变更 / 上下文压缩」一致）。 */
const LIVE_TAIL: Record<RunLiveAction["phase"], { cat: Cat; label: string }> = {
  planning: { cat: "next", label: "规划下一步…" },
  waiting: { cat: "next", label: "等待模型…" },
  thinking: { cat: "think", label: "思考中…" },
  reasoning: { cat: "think", label: "思考中…" },
  reading: { cat: "explore", label: "读取中…" },
  writing: { cat: "write", label: "编辑中…" },
  shell: { cat: "shell", label: "运行命令中…" },
  search: { cat: "explore", label: "搜索中…" },
  tool: { cat: "tool", label: "调用工具中…" },
  awaiting: { cat: "questions", label: "等待确认…" },
};

/**
 * 流尾的运行中行。
 *
 * 这里**不能**硬写 `think`：think 是「模型给出的推理内容」那一行（cat=think，
 * 由 `reasoning` 事件驱动，带内容体和耗时），默认皮肤里它是 ThoughtDetailsBlock。
 * 尾行只是「当前在等什么」的状态条，默认皮肤叫 `activity-stream-live-head`，
 * 文案由 `deriveLiveRunAction` 决定（规划下一步 / 编辑中 / 运行命令中…）。
 *
 * 护栏与默认皮肤一致：本轮已有自带转轮的行（running 工具行、未收尾的 think 行）时
 * 不再补尾行，否则同一个动作会出现两行。
 */
function LiveTailRow({ run }: { run: RunView }) {
  const action = useMemo(() => deriveLiveRunAction(run), [run]);
  const hasLiveRow = useMemo(
    () =>
      run.items.some((it, i) => {
        if (it.kind === "tool") return it.state === "running";
        if (it.kind === "reasoning") return run.items[i + 1]?.kind !== "reasoningFinished";
        return false;
      }),
    [run.items],
  );
  if (!action || hasLiveRow) return null;
  // 刚发出、模型还没开口时对齐默认皮肤：渲染思考气泡骨架（ThoughtDetailsBlock live
  // →「思考中…」），不是「规划下一步…」——那是中途等模型下一拍的文案（live.waitingModel）。
  // 判据用「有没有语义活动」而不是 items.length：起步那几个 routing / contextBreakdown /
  // queryRefined / toolResultPruned 事件不渲染成行，length 早就 > 0 了。
  const started = run.items.some(
    (it) => it.kind === "tool" || it.kind === "assistant" || it.kind === "reasoning",
  );
  const view = started ? LIVE_TAIL[action.phase] : { cat: "think" as Cat, label: "思考中…" };
  return (
    <div className="tty-tr is-run">
      <span className="tty-tr__mark">
        <span className="tty-spin" />
      </span>
      <span className={`tty-tr__cat tty-tr__cat--${view.cat}`}>{CAT_LABEL[view.cat]}</span>
      <span className="tty-tr__tx">{view.label}</span>
    </div>
  );
}

/* ---------- 顶层：流 + 输入条 ---------- */

export function TerminalStreamView(props: SessionViewProps & { pickbar?: ReactNode }) {
  const { chat } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [foldedRuns, setFoldedRuns] = useState<Set<string>>(new Set());
  // 运行中（live）行独立收起集合：live 行默认展开、可点行收起；跑完后回落到
  // expandedIds 的普通折叠逻辑（未展开 → 收起），与结束前用户收没收过无关。
  const [liveHiddenIds, setLiveHiddenIds] = useState<Set<string>>(new Set());
  const [draft, setDraft] = useState("");
  const [cursor, setCursor] = useState(0);
  // 终端皮肤输入区暂存附件（@ 引用文件 / 粘贴图片）。发送时与共享 Composer 同一
  // 分法：图片 → SendOptions.mediaPaths（Vision inline），文件 → composePrompt 拼 @path。
  const [attachmentPaths, setAttachmentPaths] = useState<string[]>([]);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [tickPos, setTickPos] = useState<number[]>([]);

  const runs = useMemo(() => chat.conversation.runs.filter((r) => !r.subagent), [chat.conversation.runs]);
  const selected = props.selectedSessionRootRunId;
  const run = selected === null ? undefined : chat.conversation.runs.find((r) => r.runId === selected);
  // 与主进程 isRunActive / 共享 Composer runActive 同口径：全会话任一 run 活跃。
  // 旧写法只看选中 run——selected 为 null 或停在旧 run 上时误判「空闲」，直接发送
  // 被主进程「a run is still in progress」打回，本地排队/多任务整条失效。
  const activeRunView = activeRun(chat.conversation);
  const live = activeRunView !== null;

  /* ── 排队 / 多任务：与共享 Composer（default 皮肤）同一套机制 ──
    忙时行为三档（与默认皮肤共用 `composerBusyBehavior`）：
    wait → 运行中回车入本地队列，本轮结束自动放行队首；
    interrupt → 插到队首并取消活着的 run，腾出位置后立刻发出；
    parallel → 不打断，直接 parallel:true 发给主进程（client-queue 下按并行分支开跑 /
    daemon-held 下落 held run）。 */
  const sessionId = selected ?? chat.conversation.runs[0]?.runId ?? null;
  const { queue, enqueue, enqueueFront, remove: removeQueued, sessionKey } = useComposerQueue(sessionId);
  const busyBehavior = composerBusyBehavior(props.composerBusyPolicy, props.composerQueuedSendPolicy);
  const parallelSend = busyBehavior === "parallel";
  const daemonHeld = props.parallelQueueMode === "daemon-held";

  /** 取消本会话所有活着的（根）run。只取消主 Run 不够：还有并行分支在跑时
   *  主进程仍会以「a run is still in progress」拒掉队列放行。 */
  const interruptLiveRuns = () => {
    const ids = runs
      .filter((r) => r.status === "executing" || r.status === "awaiting")
      .map((r) => r.runId);
    if (ids.length === 0 && activeRunView) ids.push(activeRunView.runId);
    for (const id of ids) props.onCancel(id);
  };

  const toggle = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleFold = (runId: string) => {
    setFoldedRuns((prev) => {
      const next = new Set(prev);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  };

  const toggleLiveHidden = (id: string) => {
    setLiveHiddenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const seq = run?.items.length ?? 0;

  /* ── 贴底跟随：运行中内容自动往下走，用户上翻即暂停跟随 ──
     - pinned：距底 < 40px 视为贴底；上翻读历史时暂停，拉回底部恢复。
     - 流式输出经常在**同一条事件内**增长（seq 不变），光靠 [seq] effect 会漏滚，
       所以再挂 MutationObserver 兜住任何 DOM 高度变化，rAF 节流。 */
  const pinnedRef = useRef(true);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  /* 刻度重算暴露给贴底跟随：内容长高后刻度位置同步刷新，否则 ROUND 5 旁边挂着 R3 的过期刻度 */
  const measureRef = useRef<() => void>(() => {});

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const stick = () => {
      if (!pinnedRef.current) return;
      el.scrollTop = el.scrollHeight;
    };
    const scheduled = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        stick();
        measureRef.current();
      });
    };
    // seq/轮次变化立即跟一步（比如新 ROUND 头）
    stick();
    measureRef.current();
    const mo = new MutationObserver(scheduled);
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    return () => {
      cancelAnimationFrame(raf);
      mo.disconnect();
    };
  }, [seq, runs.length, run?.lastSeq]);

  /* 滚动追踪：当前视口最顶端的轮 */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const measure = () => {
      const blocks = el.querySelectorAll<HTMLElement>(".tty-round");
      if (blocks.length === 0) return;
      const elTop = el.getBoundingClientRect().top;
      /* 按内容高度占比映射（blockTop / scrollHeight），而不是按可滚动 span：
         span 会让最后的轮算出 >1 的比例，触发全局压缩，刻度整体错位 */
      const contentH = Math.max(1, el.scrollHeight);
      const railH = Math.max(60, el.clientHeight - 20 - 5);
      let best = -1;
      let bestDist = Infinity;
      const top = elTop + 12;
      const raw: number[] = [];
      blocks.forEach((b, i) => {
        const rect = b.getBoundingClientRect();
        const d = Math.abs(rect.top - top);
        if (d < bestDist) {
          bestDist = d;
          best = i;
        }
        raw.push(Math.min(((rect.top - elTop + el.scrollTop) / contentH) * railH, railH));
      });
      setActiveIdx(best);
      /* 碰撞推挤：相邻 tick 至少间隔 MIN_GAP，溢出时整体等比压缩 */
      const MIN_GAP = 9;
      const placed: number[] = [];
      let prev = -MIN_GAP;
      for (const y of raw) {
        const next = Math.max(y, prev + MIN_GAP);
        placed.push(next);
        prev = next;
      }
      const last = placed[placed.length - 1];
      if (last > railH) {
        const k = railH / last;
        for (let i = 0; i < placed.length; i++) placed[i] = i === 0 ? placed[0] : placed[i - 1] + Math.max(MIN_GAP * k, (placed[i] - placed[i - 1]) * k);
        placed[placed.length - 1] = Math.min(placed[placed.length - 1], railH);
      }
      setTickPos(placed);
    };
    measureRef.current = measure;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    measure();
    return () => {
      el.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(raf);
    };
  }, [runs.length, run?.lastSeq, seq]);

  const jumpTo = (i: number) => {
    const block = scrollRef.current?.querySelectorAll<HTMLElement>(".tty-round")[i];
    block?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  /* ── @ 引用文件：与共享 Composer 同一套搜索钩子和选择器 ── */
  const mention = mentionAtCursor(draft, cursor);
  const mentionOpen = mention !== null;
  const { paths: mentionPaths, loading: mentionLoading, error: mentionError } = useMentionSearch(
    mentionOpen,
    mention?.query ?? "",
  );
  const [mentionIndex, setMentionIndex] = useMentionSelection(mentionPaths.length, mention?.query ?? "", mentionOpen);
  const applyMentionPick = (path: string) => {
    if (!mention) return;
    const before = draft.slice(0, mention.start);
    const after = draft.slice(mention.end);
    setDraft(`${before}${after}`.replace(/[ \t]{2,}/g, " "));
    setCursor(before.length);
    setAttachmentPaths((prev) => (prev.includes(path) ? prev : [...prev, path]));
  };

  /** 队列行「立即发送」：按当前忙时行为放行这一条。 */
  const startQueuedItem = (item: QueuedComposerPayload) => {
    removeQueued(item.id);
    const payload = {
      prompt: item.prompt,
      mode: item.mode,
      modelId: item.modelId,
      options: item.options,
      preview: item.preview,
    };
    if (!live) {
      void Promise.resolve(props.onSend(item.prompt, item.mode, item.modelId, item.options)).then((sent) => {
        if (sent === false) enqueue(payload);
      });
      return;
    }
    if (parallelSend) {
      void Promise.resolve(
        props.onSend(item.prompt, item.mode, item.modelId, { ...item.options, parallel: true }),
      ).then((sent) => {
        if (sent === false) enqueue(payload);
      });
      return;
    }
    if (busyBehavior === "interrupt") {
      // 手动点队列行才走这里：这条插队首并打断活着的 run，放行由空闲 effect 完成。
      // 被打断的那一轮在时间线上是一条「任务已取消」，这条自己成轮。
      enqueueFront(payload);
      interruptLiveRuns();
      return;
    }
    enqueue(payload);
  };

  const submit = () => {
    const { mediaPaths, explicitPaths } = partitionAttachmentPaths(attachmentPaths);
    const text = composePrompt(draft.trim(), explicitPaths);
    if (!text && mediaPaths.length === 0) return;
    const base = {
      attachActiveFile: false,
      attachSelection: false,
      ...(mediaPaths.length > 0 ? { mediaPaths: [...mediaPaths] } : {}),
    };
    setDraft("");
    setCursor(0);
    setAttachmentPaths([]);
    if (live) {
      if (parallelSend) {
        if (daemonHeld) {
          // daemon-held：立即交给主进程的 daemon 队列（落 held run）
          void props.onSend(text, chat.mode, chat.modelId, { ...base, parallel: true });
          return;
        }
        // 并行任务：不打断当前 run，作为并行分支直接发出；并发名额已满（false）时回落队列。
        void Promise.resolve(props.onSend(text, chat.mode, chat.modelId, { ...base, parallel: true })).then((sent) => {
          if (sent === false) {
            enqueue({ prompt: text, mode: chat.mode, modelId: chat.modelId, options: base, preview: queuePreviewText(text) });
          }
        });
        return;
      }
      enqueue({ prompt: text, mode: chat.mode, modelId: chat.modelId, options: base, preview: queuePreviewText(text) });
      return;
    }
    void props.onSend(text, chat.mode, chat.modelId, base);
  };

  // 本会话从「有任务在跑」变「空闲」的那一刻，放行队首（与共享 Composer 同一规则）。
  // 被发送门控拦下（false）说明没发出：重新入队，别把用户的话吞掉。
  useEffect(() => {
    if (!composerSessionWentIdle(sessionKey, live)) return;
    const next = nextQueuedForSession(readComposerQueue(), sessionKey);
    if (!next) return;
    shiftComposerQueue(sessionKey);
    void Promise.resolve(props.onSend(next.prompt, next.mode, next.modelId, next.options)).then((sent) => {
      if (sent !== false) return;
      enqueue({
        prompt: next.prompt,
        mode: next.mode,
        modelId: next.modelId,
        options: next.options,
        preview: queuePreviewText(next.prompt),
      });
    });
  }, [live, sessionKey, props.onSend, enqueue]);

  return (
    <div className="tty-stream">
      <div className="tty-stream__scroll" ref={scrollRef}>
        {runs.length === 0 ? (
          <TtyMotd {...props} />
        ) : (
          runs.map((r, i) => (
            <RunBlock key={r.runId} run={r} index={i} props={props} expandedIds={expandedIds} toggle={toggle}
              liveHiddenIds={liveHiddenIds} toggleLiveHidden={toggleLiveHidden}
              folded={foldedRuns.has(r.runId)} onToggleFold={() => toggleFold(r.runId)} />
          ))
        )}
        {activeRunView ? <LiveTailRow run={activeRunView} /> : null}
      </div>
      {runs.length >= 2 ? (
        <div className="tty-rail">
          {runs.map((r, i) => {
            const m = r.metrics;
            const wallMs = m?.wallMs ?? 0;
            const st =
              r.status === "executing" || r.status === "awaiting"
                ? "act"
                : r.status === "failed"
                  ? "err"
                  : wallMs >= 60_000
                    ? "warn"
                    : "done";
            const tip = `ROUND ${i + 1} · ${r.status.toUpperCase()} · ${m ? `↑${fmtTok(m.inputTokens)} ↓${fmtTok(m.outputTokens)} · ${fmtWall(wallMs)}` : "…"}`;
            return (
              <i
                key={r.runId}
                className={`tty-rail__tick ${st}${i === activeIdx ? " is-cur" : ""}`}
                style={{ top: `${(tickPos[i] ?? 0).toFixed(1)}px` }}
                onClick={() => jumpTo(i)}
              >
                <span className="tty-rail__tip">{tip}</span>
              </i>
            );
          })}
        </div>
      ) : null}
      {runs.length >= 2 ? (
        <div className="tty-turnnav">
          <button
            type="button"
            className="tty-turnnav__btn"
            title="上一轮"
            disabled={activeIdx <= 0}
            onClick={() => jumpTo(Math.max(0, (activeIdx < 0 ? 0 : activeIdx) - 1))}
          >
            ▲
          </button>
          <button
            type="button"
            className="tty-turnnav__btn"
            title="下一轮"
            disabled={activeIdx >= runs.length - 1}
            onClick={() => jumpTo(Math.min(runs.length - 1, (activeIdx < 0 ? 0 : activeIdx) + 1))}
          >
            ▼
          </button>
        </div>
      ) : null}
      {queue.length > 0 ? (
        <div className="tty-queue">
          <span className="tty-queue__hd">
            ┌─ queued ({queue.length})
            {busyBehavior === "parallel" ? " · parallel" : busyBehavior === "interrupt" ? " · interrupt" : ""}
          </span>
          {queue.map((q, i) => (
            <div key={q.id} className="tty-queue__row">
              <span className="tty-queue__no">Q{i + 1}</span>
              <span className="tty-queue__tx">{q.preview}</span>
              <button
                type="button"
                className="tty-queue__go"
                title={
                  busyBehavior === "interrupt"
                    ? "立即发送并打断当前任务"
                    : busyBehavior === "parallel"
                      ? "立即作为并行任务发送"
                      : "立即发送"
                }
                onClick={() => startQueuedItem(q)}
              >
                ⏎
              </button>
              <button
                type="button"
                className="tty-queue__rm"
                title="移除"
                onClick={() => removeQueued(q.id)}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {props.pickbar}
      {/* 暂存附件卡：复用共享 Composer 的附件组件（缩略图 / 点击打开 / hover 预览 / 移除），
          与默认皮肤同一套交互。图片发送走 SendOptions.mediaPaths，文件走 composePrompt。 */}
      {attachmentPaths.length > 0 ? (
        <div className="tty-media">
          <ComposerAttachments
            paths={attachmentPaths}
            onRemove={(p) => setAttachmentPaths((prev) => prev.filter((x) => x !== p))}
            onOpen={(p) => props.onOpenAttachment?.(p)}
            loadPreview={props.loadAttachmentPreview}
          />
        </div>
      ) : null}
      {mentionOpen ? (
        <MentionPicker
          open
          paths={mentionPaths}
          loading={mentionLoading}
          error={mentionError}
          selectedIndex={mentionIndex}
          onSelectedIndexChange={setMentionIndex}
          onPick={applyMentionPick}
        />
      ) : null}
      <div className="tty-inputbar">
        <span className="tty-pr">❯</span>
        <input
          value={draft}
          placeholder={
            live
              ? busyBehavior === "parallel"
                ? "运行中 — 回车即并行新任务"
                : busyBehavior === "interrupt"
                  ? "运行中 — 回车排队，点队列 ⏎ 可打断并立即发送"
                  : "运行中 — 回车排队，本轮结束自动发送"
              : attachmentPaths.length > 0
                ? "已附附件，回车发送（可再加说明）"
                : "发送后续指令，@ 引用文件"
          }
          onChange={(e) => {
            setDraft(e.target.value);
            setCursor(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
          }}
          onSelect={(e) => setCursor(e.currentTarget.selectionStart ?? 0)}
          onPaste={(e) => {
            // 终端皮肤输入区支持粘贴图片：走与共享 Composer 相同的
            // onPasteAttach → files:savePaste → 附件卡链路。纯文本粘贴不受影响。
            if (!props.onPasteAttach) return;
            const files = dataTransferFiles(e.clipboardData);
            if (files.length === 0) return;
            e.preventDefault();
            void Promise.resolve(props.onPasteAttach(files))
              .then((paths) => {
                setAttachmentPaths((prev) => {
                  const add = paths.filter((p) => !prev.includes(p));
                  return add.length > 0 ? [...prev, ...add] : prev;
                });
              })
              .catch((err: unknown) =>
                pushNotification(`粘贴图片失败：${err instanceof Error ? err.message : String(err)}`),
              );
          }}
          onKeyDown={(e) => {
            // @ 补全打开时，方向键/回车/Tab/Esc 先服务选择器，不做发送。
            if (mentionOpen && mentionPaths.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setMentionIndex((i) => Math.min(mentionPaths.length - 1, i + 1));
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setMentionIndex((i) => Math.max(0, i - 1));
                return;
              }
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                const path = mentionPaths[mentionIndex];
                if (path) applyMentionPick(path);
                return;
              }
              if (e.key === "Tab") {
                e.preventDefault();
                const path = mentionPaths[mentionIndex];
                if (path) applyMentionPick(path);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                const next = `${draft.slice(0, mention!.start)}${draft.slice(mention!.end)}`;
                setDraft(next);
                setCursor(mention!.start);
                return;
              }
            }
            if (e.key === "Enter") submit();
          }}
        />
        {activeRunView ? (
          <button type="button" className="tty-send tty-stop" onClick={() => props.onCancel(activeRunView.runId)}>
            STOP ■
          </button>
        ) : (
          <button type="button" className="tty-send" onClick={submit}>
            SEND ⏎
          </button>
        )}
      </div>
    </div>
  );
}
