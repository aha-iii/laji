/**
 * mystic 皮肤「天机阁」· 会话页（槽位1：sessionView）。
 *
 * 版式对齐 terminal 皮肤的密排行语言：
 *   ROUND 头 → 第N卦·卦名；思考/工具 → `[cat 64px][单行截断 text][▸][dur]`
 *   点击行展开内容体（推演全文 / shell 输出 / diff / MCP 报文），再点收起；
 *   工具名不走原始 builtin:xxx → 美化 + 归入命理栏目：排盘(shell)/朱批(write)/
 *   问灵(mcp)/观星(explore)/起卦(其余)；结论 → 批曰卷轴；审批 → 天机可泄；
 *   文件变更 → 天机变动（可展开逐文件，点击打开）。
 * 输入区 = 共享 Composer（与 default 皮肤同一组件）：模型/模式/专家/MCP/技能/沙箱/
 *   记忆全组选择器 + @ 引用文件 + 粘贴图片附件 + 排队/并行 + 中止，一个不缺。
 * 数据接线：数据从 SessionViewProps 进，动作全走回调出站，不碰 IPC。
 * 视觉：prototype.html（本包根目录）。
 */

import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { RunView, ToolItem } from "@laji/client-core/shared/model";
import { activeSessionRuns } from "@laji/client-core/shared/reducer";
import type { SessionViewProps } from "@laji/ui/session-view-types";
import { Composer } from "@laji/ui/components/Composer";
import { Markdown } from "@laji/ui/components/Markdown";
import { openFilePathMenu, setFilePathMenuHandlers } from "@laji/ui/components/FilePathMenuBus";
import { formatDateTime } from "@laji/ui/format";
import { useMultitaskUi } from "@nerve-ext/webview/useMultitaskUi";
import { invoke } from "../../bridge";
import { pushNotification } from "../../notify";

const isLive = (r?: RunView) => r?.status === "executing" || r?.status === "awaiting";

/** 一二三四五六七八九十……（卦序） */
const CN_NUM = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
const cnNum = (n: number): string =>
  n <= 10 ? CN_NUM[n] ?? String(n) : n < 20 ? `十${CN_NUM[n - 10] ?? n}` : String(n);

/** 卦名轮换（演示用吉名表；真实卦象推断留给二期） */
const GU_NAMES = ["乾为天", "泽火革", "水火既济", "地天泰", "风雷益", "山火贲", "天火同人", "火泽睽"];
const guName = (n: number) => GU_NAMES[n % GU_NAMES.length] ?? "未济";

const RUN_VERDICT: Record<string, { stick: string; cls: string }> = {
  executing: { stick: "起卦中", cls: "is-live" },
  awaiting: { stick: "待天机", cls: "is-live" },
  completed: { stick: "已应验", cls: "is-up" },
  succeeded: { stick: "已应验", cls: "is-up" },
  failed: { stick: "有凶", cls: "is-down" },
  cancelled: { stick: "收卦", cls: "is-mid" },
};

/** 墙钟：53s / 13m11s */
function fmtWall(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/** 工具时长：8123ms → 8.1s */
function fmtSecs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : fmtWall(ms);
}

/** 紧凑卦金：5359630 → 5.36M */
function fmtTok(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/* ── 工具名与参数美化（对齐 terminal 皮肤的 prettyToolName 一套） ── */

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

function firstLine(text: string, max = 110): string {
  const l = (text ?? "").trim().split("\n", 1)[0] ?? "";
  return l.length > max ? `${l.slice(0, max)}…` : l;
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

/** 工具 → 命理栏目 + 单行标题（排盘=shell / 朱批=write / 问灵=mcp / 观星=explore / 起卦=其余） */
function toolCatAndTitle(it: ToolItem): { cat: string; title: string } {
  const n = it.toolName.toLowerCase();
  const args = parseArgs(it.argumentsJson);
  if (/(shell|run_command|bash|cmd|exec|terminal)/.test(n)) {
    const cmd = argStr(args, ["command", "cmd", "script", "args"]);
    return { cat: "排盘", title: cmd ? `$ ${firstLine(cmd, 90)}` : prettyToolName(it.toolName) };
  }
  if (/(write|edit|apply|patch|create_file|replace|delete|rename)/.test(n)) {
    const p =
      argStr(args, ["file_path", "path", "file", "target_file"]) ||
      patchPath(`${it.writePreview ?? ""}\n${it.argumentsJson ?? ""}\n${it.output ?? ""}`);
    return { cat: "朱批", title: p ? `批改 ${firstLine(p, 80)}` : "批改文件" };
  }
  if (n.startsWith("mcp__") || n.includes(".") || /mcp/.test(n)) {
    const label = prettyToolName(it.toolName);
    const q = argStr(args, ["query", "q", "entity", "table"]);
    return { cat: "问灵", title: q ? `${label} · ${firstLine(q, 40)}` : label };
  }
  if (/(grep|search|glob|find|read|list|explore|ls\b)/.test(n)) {
    const q = argStr(args, ["pattern", "query", "q", "path", "file_path", "glob"]);
    return { cat: "观星", title: q ? `窥探 ${firstLine(q, 60)}` : "窥探天机" };
  }
  const name = prettyToolName(it.toolName);
  const arg = firstLine(it.argumentsJson, 40);
  return { cat: "起卦", title: arg ? `${name} ${arg}` : name };
}

/* ── 可展开行：单行截断 + 内容体 ── */

interface BodyLine {
  t: string;
  cls?: "add" | "del" | "dim";
  path?: string;
}

function lines(text: string, max = 80): BodyLine[] {
  const out = (text ?? "").split("\n").filter((l) => l.trim().length > 0).map((t) => ({ t }));
  return out.length > max ? [...out.slice(0, max), { t: `… 还有 ${out.length - max} 行`, cls: "dim" }] : out;
}

/** 工具体：shell 输出 / write diff / MCP 报文 / 通用输出 */
function toolBody(it: ToolItem): BodyLine[] {
  const cat = toolCatAndTitle(it).cat;
  if (cat === "排盘") {
    return lines(it.output);
  }
  if (cat === "朱批") {
    const preview = it.writePreview?.trim();
    if (preview) {
      return preview.split("\n").slice(0, 80).map((t) => ({
        // diff 结构行（---/+++/@@）不是增删内容，不染红绿。
        cls: /^(---|\+\+\+|@@)/.test(t) ? "dim" : t.startsWith("+") ? "add" : t.startsWith("-") ? "del" : "dim",
        t,
      }));
    }
    return lines(it.output, 8);
  }
  if (cat === "问灵") {
    const req = firstLine(it.argumentsJson, 90);
    const res = firstLine(it.output, 90);
    const out: BodyLine[] = [{ t: `→ ${prettyToolName(it.toolName)}(${req})`, cls: "dim" }];
    if (res) out.push({ t: `← ${it.state === "ok" ? "应" : "凶"} ${res}`, cls: it.state === "failed" ? "del" : undefined });
    return out;
  }
  return lines(it.output);
}

/** 栏目 → 色类（对齐 terminal 皮肤 think/explore/mcp/shell/write 分色） */
const CAT_CLS: Record<string, string> = {
  推演: "think",
  观星: "explore",
  问灵: "mcp",
  排盘: "shell",
  朱批: "write",
  天机: "files",
  起卦: "misc",
};

/** 过程行：`[cat][单行截断][▸][dur]`，点行展开内容体。 */
function Row({ id, cat, text, state, dur, body, expandedIds, toggle, onOpenPath }: {
  id: string;
  cat: string;
  text: string;
  state?: "gold" | "bad" | "reason" | "";
  dur?: string;
  body: BodyLine[];
  expandedIds: Set<string>;
  toggle(id: string): void;
  onOpenPath?(p: string): void;
}) {
  const hasBody = body.length > 0;
  const open = expandedIds.has(id);
  return (
    <>
      <div
        className={`ms-rowline${hasBody ? " has-more" : ""}${open ? " is-open" : ""}`}
        onClick={hasBody ? () => toggle(id) : undefined}
      >
        <span className={`ms-cat${CAT_CLS[cat] ? ` is-${CAT_CLS[cat]}` : ""}`}>{cat}</span>
        <span className={`ms-tx${state ? ` ${state}` : ""}`}>{text}</span>
        {hasBody ? <span className="ms-caret">{open ? "▾" : "▸"}</span> : null}
        {dur ? <span className="ms-dur">{dur}</span> : null}
      </div>
      {hasBody && open ? (
        <div className="ms-body">
          {body.map((ln, i) => (
            <div
              key={i}
              className={`ms-bln${ln.cls ? ` is-${ln.cls}` : ""}${ln.path ? " has-file" : ""}`}
              title={ln.path ?? undefined}
              onClick={ln.path && onOpenPath ? () => { if (ln.path) onOpenPath(ln.path); } : undefined}
              onContextMenu={
                ln.path
                  ? (e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      openFilePathMenu(ln.path!, e.clientX, e.clientY);
                    }
                  : undefined
              }
            >
              {ln.t}
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

function GuBlock({ run, index, props, expandedIds, toggle }: {
  run: RunView;
  index: number;
  props: SessionViewProps;
  expandedIds: Set<string>;
  toggle(id: string): void;
}) {
  const live = isLive(run);
  const verdict = RUN_VERDICT[run.status] ?? { stick: run.status, cls: "is-mid" };
  const openPath = props.onOpenFile;
  const openChangedPath = (path: string) => openPath(path, undefined, undefined, "diff");

  /* 批曰/卦象 markdown 内的文件引用（a.md-file-link）：右键弹文件菜单（左键打开走 onOpenFile） */
  const mdFileMenu = (e: ReactMouseEvent) => {
    const a = (e.target as HTMLElement | null)?.closest?.("a.md-file-link");
    const path = a?.getAttribute("data-file-path") ?? "";
    if (!path) return;
    e.preventDefault();
    e.stopPropagation();
    openFilePathMenu(path, e.clientX, e.clientY);
  };

  return (
    <div className="ms-gu">
      <div className="ms-gu-hd">
        {"── 第 "}
        <span className="ms-gold">{cnNum(index + 1)}</span>
        {` 卦 · `}
        <span className="ms-gold">{guName(index)}</span>
        {" ──"}
        <span style={{ color: "var(--ms-faint)" }}>　{verdict.stick}</span>
      </div>

      {run.prompt ? (
        <div className="ms-ask">
          <span className="ms-mk">❮ 问：</span>
          <span className="ms-tx">{run.prompt}</span>
        </div>
      ) : null}

      {run.items.map((it, idx) => {
        switch (it.kind) {
          case "assistant":
            return (
              <div key={it.id} className="ms-piangu">
                <div className="ms-p-hd">批 曰</div>
                {/* 结论正文走共享 Markdown 渲染：粗体/行内码/列表/代码块不再是裸星号 */}
                <div className="ms-p-bd ms-md" onContextMenu={mdFileMenu}>
                  <Markdown text={it.text} streaming={false} onOpenFile={openPath} />
                </div>
              </div>
            );
          case "reasoning": {
            // 终态事件紧跟在推演事件之后（与 terminal 皮肤同规则）
            const next = run.items[idx + 1];
            const fin = next?.kind === "reasoningFinished" ? next : undefined;
            const running = live && !fin;
            const dur = fin ? fmtSecs(fin.endedAtMs - (it.startedAtMs ?? fin.endedAtMs)) : undefined;
            return (
              <Row
                key={it.id}
                id={it.id}
                cat="推演"
                text={running ? "推演中…" : firstLine(it.text, 120)}
                state="reason"
                dur={running ? undefined : dur}
                body={lines(it.text)}
                expandedIds={expandedIds}
                toggle={toggle}
              />
            );
          }
          case "tool": {
            // update_todos / ask_questions 不渲染原始工具行：状态由求示下盒表达
            if (/update_todos|ask_questions/i.test(it.toolName)) return null;
            const { cat, title } = toolCatAndTitle(it);
            const running = it.state === "running";
            const awaiting = it.state === "awaiting";
            return (
              <div key={it.id}>
                <Row
                  id={it.id}
                  cat={cat}
                  text={`${running ? "◉ " : awaiting ? "◇ " : it.state === "failed" ? "✕ " : "· "}${title}`}
                  state={running || awaiting ? "gold" : it.state === "failed" ? "bad" : "gold"}
                  dur={running ? "演算中" : awaiting ? "待允" : it.state === "failed" ? "有失" : fmtSecs(it.durationMs)}
                  body={toolBody(it)}
                  expandedIds={expandedIds}
                  toggle={toggle}
                  onOpenPath={openPath}
                />
                {it.approval && it.approval.decision === "pending" ? (
                  <ApprovalBox runId={run.runId} approval={it.approval} props={props} />
                ) : null}
              </div>
            );
          }
          case "approval":
            return it.approval.decision === "pending" ? (
              <ApprovalBox key={it.id} runId={run.runId} approval={it.approval} props={props} />
            ) : null;
          case "questions":
            return (
              <div key={it.id} className="ms-askbox">
                <div className="ms-hd">求 示 下</div>
                <div className="ms-q">{it.prompt}</div>
                <div className="ms-acts">
                  {(it.options ?? []).map((o) => (
                    <button key={o.id} type="button" onClick={() => props.onDecideQuestions?.(run.runId, it.callId, "answer", o.label)}>
                      {o.label}
                    </button>
                  ))}
                </div>
              </div>
            );
          case "plan":
            return (
              <div key={it.id} className="ms-askbox">
                <div className="ms-hd">卦 象 · 行 事 之 策</div>
                <div className="ms-q ms-md" onContextMenu={mdFileMenu}>
                  <Markdown text={it.planMarkdown} streaming={false} onOpenFile={openPath} />
                </div>
                {it.decision === "pending" ? (
                  <div className="ms-acts">
                    <button type="button" onClick={() => props.onDecidePlan(run.runId, it.callId, "approve", it.planMarkdown)}>依卦而行</button>
                    <button type="button" className="ms-no" onClick={() => props.onDecidePlan(run.runId, it.callId, "reject", it.planMarkdown)}>另择吉日</button>
                  </div>
                ) : (
                  <div className="ms-q" style={{ color: "var(--ms-dim)" }}>{it.decision}</div>
                )}
              </div>
            );
          case "filesChanged": {
            return (
              <Row
                key={it.id}
                id={it.id}
                cat="天机"
                text={`天机变动 × ${it.files.length}`}
                body={it.files.map((f) => ({
                  t: `${f.kind === "renamed" && f.previousPath ? `${f.previousPath} → ` : ""}${f.path}`,
                  cls: f.kind === "deleted" ? "del" : f.kind === "created" ? "add" : undefined,
                  path: f.path,
                }))}
                expandedIds={expandedIds}
                toggle={toggle}
                onOpenPath={openChangedPath}
              />
            );
          }
          case "error":
            return <div key={it.id} className="ms-error">凶 · {it.code}: {it.message}</div>;
          default:
            return null;
        }
      })}

      {/* 轮尾天机变动（汇总） */}
      {run.changes && run.changes.files.length > 0 ? (
        <Row
          id={`${run.runId}-changes`}
          cat="天机"
          text={`天机变动 × ${run.changes.files.length}`}
          body={run.changes.files.map((f) => ({
            t: `+${f.addedLines} −${f.removedLines}  ${f.kind === "renamed" && f.previousPath ? `${f.previousPath} → ` : ""}${f.path}`,
            cls: f.kind === "deleted" ? "del" : f.kind === "created" ? "add" : undefined,
            path: f.path,
          }))}
          expandedIds={expandedIds}
          toggle={toggle}
          onOpenPath={openChangedPath}
        />
      ) : null}

      {/* 一炷香（token/墙钟） */}
      {!live && run.metrics ? (
        <div className="ms-incense">
          {"└─ 一炷香（"}
          <b>{fmtWall(run.metrics.wallMs ?? (run.endedAtMs ? run.endedAtMs - run.createdAtMs : 0))}</b>
          {"）· 卦金 ↑"}
          <b>{fmtTok(run.metrics.inputTokens)}</b>
          {" ↓"}
          <b>{fmtTok(run.metrics.outputTokens)}</b>
          {run.metrics.cacheReadTokens > 0 ? (
            <>
              {" · 虔诚度 "}
              <b>{fmtTok(run.metrics.cacheReadTokens)}</b>
            </>
          ) : null}
          {run.createdAtMs > 0 ? (
            <>
              {" · 起卦 "}
              <b>{formatDateTime(run.createdAtMs)}</b>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** 天机可泄（审批盒）。 */
function ApprovalBox({ runId, approval, props }: {
  runId: string;
  approval: { callId: string; toolName: string; reason?: string; decision: string };
  props: SessionViewProps;
}) {
  return (
    <div className="ms-askbox">
      <div className="ms-hd">天 机 可 泄 ？</div>
      <div className="ms-q">{prettyToolName(approval.toolName)}{approval.reason ? ` — ${firstLine(approval.reason, 90)}` : ""}</div>
      <div className="ms-acts">
        <button type="button" onClick={() => props.onApprove(runId, approval.callId, "allow")}>顺天意</button>
        <button type="button" className="ms-no" onClick={() => props.onApprove(runId, approval.callId, "deny")}>逆天命</button>
      </div>
    </div>
  );
}

export function MysticSessionView(props: SessionViewProps) {
  const { chat } = props;

  /* ── 文件右键菜单（与默认/terminal 皮肤同一套 FilePathMenuBus）──
     流内文件行右键 openFilePathMenu 时由这里兜住动作。 */
  const onOpenFileProp = props.onOpenFile;
  useEffect(() => {
    const report = (action: string, e: unknown) =>
      pushNotification(`${action}失败：${e instanceof Error ? e.message : String(e)}`);
    setFilePathMenuHandlers({
      onOpenFile: (path, openMode) => onOpenFileProp(path, undefined, undefined, openMode),
      onOpenInBrowser: (path) => {
        void invoke("files:openInBrowser", { path }).catch((e: unknown) => report("在外部浏览器打开", e));
      },
      onCopyFilePath: (path) => {
        void invoke("files:resolvePath", { path }).then(
          (abs) => navigator.clipboard.writeText(abs),
          () => navigator.clipboard.writeText(path),
        );
      },
      onRevealInFolder: (path) => {
        void invoke("files:revealInFolder", { path }).catch((e: unknown) => report("在文件管理器中显示", e));
      },
    });
    return () => setFilePathMenuHandlers(null);
  }, [onOpenFileProp]);

  const runs = useMemo(() => chat.conversation.runs.filter((r) => !r.subagent), [chat.conversation.runs]);
  const run = props.selectedSessionRootRunId === null ? undefined : runs.find((r) => r.runId === props.selectedSessionRootRunId);
  const live = isLive(run);
  /** 内容体展开状态（点行切换）。 */
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const bottomRef = useRef<HTMLDivElement>(null);

  const toggle = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // 自动滚动的触发源 = 全部卦的 item 总数。旧写法只数选中的根 run —— 后续每一卦都是
  // 新的子 run，item 增长不改变根 run 的 items.length，时间线不再跟滚，新卦的内容被压在
  // 可视区下面（看起来像被输入区「遮住」，实际是没滚到底）。
  const seq = useMemo(() => runs.reduce((n, r) => n + r.items.length, 0), [runs]);
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [seq, runs.length]);

  /* 多任务/并行队列：与 ChatView 同一钩子，喂给共享 Composer */
  const multitask = useMultitaskUi(chat.conversation, chat.parallelQueue);
  const connected = chat.connection?.status === "connected";

  return (
    <div className="ms-page">
      <header className="ms-topbar">
        <span className="ms-brand">天 机 阁</span>
        <span className="ms-almanac">
          宜：<b>重构 温故知新</b>　忌：<b>硬编码 口出狂言</b>
        </span>
      </header>

      <main className="ms-stream">
        {runs.length === 0 ? (
          <div className="ms-gu-hd">诚心求问，一卦一事 —— 输入第一条消息起卦</div>
        ) : (
          runs.map((r, i) => (
            <GuBlock key={r.runId} run={r} index={i} props={props} expandedIds={expandedIds} toggle={toggle} />
          ))
        )}
        {live ? <div className="ms-rowline"><span className="ms-cat">推演</span><span className="ms-tx is-reason">◉ 运行中…</span></div> : null}
        <div ref={bottomRef} />
      </main>

      {/* 输入区 = 共享 Composer：模型/模式/专家/MCP/技能/沙箱/记忆 + @文件 + 图片附件 + 排队 + 中止。
          视觉由 mystic.css 的 `.ms-page .composer` 段统一染成玄门风。 */}
      <Composer
        mode={chat.mode}
        sandboxScope={chat.sandboxScope}
        toolSurface={chat.toolSurface}
        modelId={chat.modelId}
        models={chat.config?.models ?? []}
        editor={chat.editor}
        parentRunId={chat.parentRunId}
        disabled={chat.sending}
        activeRunId={activeSessionRuns(chat.conversation).at(-1)?.runId ?? null}
        sessionId={props.selectedSessionRootRunId ?? chat.conversation.runs[0]?.runId ?? null}
        workspaceRoot={chat.config?.workspaceRoot}
        runningRuns={multitask.running}
        mainRunId={multitask.mainRunId}
        parallelQueue={multitask.parallelQueue}
        onOpenTaskDetail={multitask.openTaskDetail}
        onParallelQueueStart={props.onParallelQueueStart}
        onParallelQueueRemove={props.onParallelQueueRemove}
        onParallelQueueUpdate={props.onParallelQueueUpdate}
        connected={connected}
        connectionStatus={chat.connection?.status ?? null}
        picking={props.picking}
        pickedFile={props.pickedFile}
        promptSeed={props.selectedSessionPrompt ? { id: 0, text: props.selectedSessionPrompt } : null}
        prefill={props.prefill ?? null}
        onSend={props.onSend}
        onModeChange={props.onModeChange}
        onSandboxScopeChange={props.onSandboxScopeChange}
        memoryPolicy={props.memoryPolicy}
        onMemoryPolicyChange={props.onMemoryPolicyChange}
        onToolSurfaceChange={props.onToolSurfaceChange}
        onModelChange={props.onModelChange}
        modelEfforts={props.modelEfforts}
        onModelEffortChange={props.onModelEffortChange}
        modelContexts={props.modelContexts}
        onModelContextChange={props.onModelContextChange}
        globalEffort={props.globalEffort}
        onGlobalEffortChange={props.onGlobalEffortChange}
        onPickFile={props.onPickFile}
        onPasteAttach={props.onPasteAttach}
        onPasteAttachError={props.onPasteAttachError}
        onOpenAttachment={props.onOpenAttachment}
        loadAttachmentPreview={props.loadAttachmentPreview}
        onCancelRun={props.onCancel}
        onNewSession={props.onNewSession}
        onOpenSettings={props.onOpenSettings}
        onOpenMemorySettings={props.onOpenMemorySettings}
        skills={props.skills}
        connectors={props.connectors}
        experts={props.experts}
        marketExperts={props.marketExperts}
        onManageSkills={props.onManageSkills}
        onUploadSkill={props.onUploadSkill}
        onManageConnectors={props.onManageConnectors}
        onInstallExpert={props.onInstallExpert}
        onUploadExpert={props.onUploadExpert}
        onManageExperts={props.onManageExperts}
        onOpenSkillDetail={props.onOpenSkillDetail}
        onOpenConnectorDetail={props.onOpenConnectorDetail}
        onOpenExpertDetail={props.onOpenExpertDetail}
        toolDefaultsKey={props.toolDefaultsKey}
        defaultSkills={props.defaultSkills}
        defaultConnectors={props.defaultConnectors}
        defaultExperts={props.defaultExperts}
        onToolDefaultsChange={props.onToolDefaultsChange}
        pendingQuestion={null}
        onDecideQuestions={props.onDecideQuestions}
        pendingPlan={null}
        planExecuteAfterApprove={props.planApproveAutoExecute ?? false}
        onDecidePlan={props.onDecidePlan}
        onOpenPlan={props.onOpenPlan}
        composerEnterWithCtrl={props.composerEnterWithCtrl}
        composerBusyPolicy={props.composerBusyPolicy}
        parallelQueueMode={props.parallelQueueMode}
        composerQueuedSendPolicy={props.composerQueuedSendPolicy}
      />

      <div className="ms-statusbar">
        <span className="ms-right">
          <span>玄金 · {runs.length > 0 ? guName(runs.length - 1) : "未起卦"}</span>
          <span>{runs.length} 卦</span>
        </span>
      </div>
    </div>
  );
}
