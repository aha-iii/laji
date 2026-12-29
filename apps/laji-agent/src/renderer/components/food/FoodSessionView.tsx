/**
 * food 皮肤「知味馆」· 会话页（槽位1：sessionView）。
 *
 * 版式对齐 terminal / mystic 皮肤的密排行语言：
 *   ROUND 头 → 第N道·菜名；思考/工具 → `[cat 64px][单行截断 text][▸][dur]`
 *   点击行展开内容体（做法全文 / shell 输出 / diff / MCP 报文），再点收起；
 *   工具名不走原始 builtin:xxx → 美化 + 归入后厨栏目：打荷(think)/颠勺(shell)/
 *   摆盘(write)/试吃(read)/外卖(mcp)/点单(其余)；文件变更 → 上菜；结论 → 尝曰；
 *   审批 → 灶台请示；计划 → 菜单。
 * 数据接线与 console/terminal/mystic 相同：数据从 SessionViewProps 进，动作全走
 * 回调出站，不碰 IPC。
 * 视觉：prototype.html（本包根目录）。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type { RunView, ToolItem } from "@laji/client-core/shared/model";
import type { SessionViewProps } from "@laji/ui/session-view-types";
import { formatDateTime } from "@laji/ui/format";

const isLive = (r?: RunView) => r?.status === "executing" || r?.status === "awaiting";

/** 一二三四五六七八九十……（菜序） */
const CN_NUM = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
const cnNum = (n: number): string =>
  n <= 10 ? CN_NUM[n] ?? String(n) : n < 20 ? `十${CN_NUM[n - 10] ?? n}` : String(n);

/** 菜名轮换（演示用招牌菜表；真实菜名留给二期） */
const DISH_NAMES = ["红烧肉", "文思豆腐", "龙井虾仁", "宫保鸡丁", "松鼠桂鱼", "东坡肘子", "开水白菜", "佛跳墙"];
const dishName = (n: number) => DISH_NAMES[n % DISH_NAMES.length] ?? "家常菜";

const RUN_VERDICT: Record<string, { stick: string; cls: string }> = {
  executing: { stick: "烹制中", cls: "is-live" },
  awaiting: { stick: "待火候", cls: "is-live" },
  completed: { stick: "已出锅", cls: "is-up" },
  succeeded: { stick: "已出锅", cls: "is-up" },
  failed: { stick: "糊了", cls: "is-down" },
  cancelled: { stick: "打烊", cls: "is-mid" },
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

/** 紧凑食材量：5359630 → 5.36M */
function fmtTok(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/* ── 工具名与参数美化（对齐 terminal/mystic 皮肤的 prettyToolName 一套） ── */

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

/** 工具 → 后厨栏目 + 单行标题（颠勺=shell / 摆盘=write / 外卖=mcp / 试吃=read / 点单=其余） */
function toolCatAndTitle(it: ToolItem): { cat: string; title: string } {
  const n = it.toolName.toLowerCase();
  const args = parseArgs(it.argumentsJson);
  if (/(shell|run_command|bash|cmd|exec|terminal)/.test(n)) {
    const cmd = argStr(args, ["command", "cmd", "script", "args"]);
    return { cat: "颠勺", title: cmd ? `$ ${firstLine(cmd, 90)}` : prettyToolName(it.toolName) };
  }
  if (/(write|edit|apply|patch|create_file|replace|delete|rename)/.test(n)) {
    const p =
      argStr(args, ["file_path", "path", "file", "target_file"]) ||
      patchPath(`${it.writePreview ?? ""}\n${it.argumentsJson ?? ""}\n${it.output ?? ""}`);
    return { cat: "摆盘", title: p ? `装盘 ${firstLine(p, 80)}` : "装盘文件" };
  }
  if (n.startsWith("mcp__") || n.includes(".") || /mcp/.test(n)) {
    const label = prettyToolName(it.toolName);
    const q = argStr(args, ["query", "q", "entity", "table"]);
    return { cat: "外卖", title: q ? `${label} · ${firstLine(q, 40)}` : label };
  }
  if (/(grep|search|glob|find|read|list|explore|ls\b)/.test(n)) {
    const q = argStr(args, ["pattern", "query", "q", "path", "file_path", "glob"]);
    return { cat: "试吃", title: q ? `尝一口 ${firstLine(q, 60)}` : "尝一口后厨" };
  }
  const name = prettyToolName(it.toolName);
  const arg = firstLine(it.argumentsJson, 40);
  return { cat: "点单", title: arg ? `${name} ${arg}` : name };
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
  const n = it.toolName.toLowerCase();
  const cat = toolCatAndTitle(it).cat;
  if (cat === "颠勺") {
    return lines(it.output);
  }
  if (cat === "摆盘") {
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
  if (cat === "外卖") {
    const req = firstLine(it.argumentsJson, 90);
    const res = firstLine(it.output, 90);
    const out: BodyLine[] = [{ t: `→ ${prettyToolName(it.toolName)}(${req})`, cls: "dim" }];
    if (res) out.push({ t: `← ${it.state === "ok" ? "送到" : "洒了"} ${res}`, cls: it.state === "failed" ? "del" : undefined });
    return out;
  }
  return lines(it.output);
}

/** 栏目 → 色类（对齐 terminal 皮肤 think/explore/mcp/shell/write 分色） */
const CAT_CLS: Record<string, string> = {
  打荷: "think",
  试吃: "explore",
  外卖: "mcp",
  颠勺: "shell",
  摆盘: "write",
  上菜: "files",
  点单: "misc",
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
        className={`fd-rowline${hasBody ? " has-more" : ""}${open ? " is-open" : ""}`}
        onClick={hasBody ? () => toggle(id) : undefined}
      >
        <span className={`fd-cat${CAT_CLS[cat] ? ` is-${CAT_CLS[cat]}` : ""}`}>{cat}</span>
        <span className={`fd-tx${state ? ` ${state}` : ""}`}>{text}</span>
        {hasBody ? <span className="fd-caret">{open ? "▾" : "▸"}</span> : null}
        {dur ? <span className="fd-dur">{dur}</span> : null}
      </div>
      {hasBody && open ? (
        <div className="fd-body">
          {body.map((ln, i) => (
            <div
              key={i}
              className={`fd-bln${ln.cls ? ` is-${ln.cls}` : ""}${ln.path ? " has-file" : ""}`}
              title={ln.path ?? undefined}
              onClick={ln.path && onOpenPath ? () => { if (ln.path) onOpenPath(ln.path); } : undefined}
            >
              {ln.t}
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

function DishBlock({ run, index, props, expandedIds, toggle }: {
  run: RunView;
  index: number;
  props: SessionViewProps;
  expandedIds: Set<string>;
  toggle(id: string): void;
}) {
  const live = isLive(run);
  const verdict = RUN_VERDICT[run.status] ?? { stick: run.status, cls: "is-mid" };
  const openPath = props.onOpenFile ? (p: string) => props.onOpenFile(p) : undefined;
  const openChangedPath = (path: string) => props.onOpenFile(path, undefined, undefined, "diff");

  return (
    <div className="fd-dish">
      <div className="fd-dish-hd">
        {"── 第 "}
        <span className="fd-flame">{cnNum(index + 1)}</span>
        {` 道 · `}
        <span className="fd-flame">{dishName(index)}</span>
        {" ──"}
        <span style={{ color: "var(--fd-faint)" }}>　{verdict.stick}</span>
      </div>

      {run.prompt ? (
        <div className="fd-ask">
          <span className="fd-mk">❮ 点：</span>
          <span className="fd-tx">{run.prompt}</span>
        </div>
      ) : null}

      {run.items.map((it, idx) => {
        switch (it.kind) {
          case "assistant":
            return (
              <div key={it.id} className="fd-changyue">
                <div className="fd-cy-hd">尝 曰</div>
                <div className="fd-cy-bd">{it.text}</div>
              </div>
            );
          case "reasoning": {
            // 终态事件紧跟在打荷事件之后（与 terminal 皮肤同规则）
            const next = run.items[idx + 1];
            const fin = next?.kind === "reasoningFinished" ? next : undefined;
            const running = live && !fin;
            const dur = fin ? fmtSecs(fin.endedAtMs - (it.startedAtMs ?? fin.endedAtMs)) : undefined;
            return (
              <Row
                key={it.id}
                id={it.id}
                cat="打荷"
                text={running ? "备菜中…" : firstLine(it.text, 120)}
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
                  dur={running ? "烹制中" : awaiting ? "待允" : it.state === "failed" ? "砸锅" : fmtSecs(it.durationMs)}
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
              <div key={it.id} className="fd-askbox">
                <div className="fd-hd">缺 啥 ？</div>
                <div className="fd-q">{it.prompt}</div>
                <div className="fd-acts">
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
              <div key={it.id} className="fd-askbox">
                <div className="fd-hd">菜 单 · 上 菜 之 序</div>
                <pre className="fd-q" style={{ margin: 0, whiteSpace: "pre-wrap", font: "inherit" }}>{it.planMarkdown}</pre>
                {it.decision === "pending" ? (
                  <div className="fd-acts">
                    <button type="button" onClick={() => props.onDecidePlan(run.runId, it.callId, "approve", it.planMarkdown)}>照单开火</button>
                    <button type="button" className="fd-no" onClick={() => props.onDecidePlan(run.runId, it.callId, "reject", it.planMarkdown)}>回炉重议</button>
                  </div>
                ) : (
                  <div className="fd-q" style={{ color: "var(--fd-dim)" }}>{it.decision}</div>
                )}
              </div>
            );
          case "filesChanged": {
            const id = it.id;
            return (
              <Row
                key={id}
                id={id}
                cat="上菜"
                text={`上菜 × ${it.files.length}`}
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
            return <div key={it.id} className="fd-error">糊了 · {it.code}: {it.message}</div>;
          default:
            return null;
        }
      })}

      {/* 轮尾上菜（汇总） */}
      {run.changes && run.changes.files.length > 0 ? (
        <Row
          id={`${run.runId}-changes`}
          cat="上菜"
          text={`上菜 × ${run.changes.files.length}`}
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

      {/* 火候（token/墙钟） */}
      {!live && run.metrics ? (
        <div className="fd-heat">
          {"└─ 火候（"}
          <b>{fmtWall(run.metrics.wallMs ?? (run.endedAtMs ? run.endedAtMs - run.createdAtMs : 0))}</b>
          {"）· 食材 ↑"}
          <b>{fmtTok(run.metrics.inputTokens)}</b>
          {" ↓"}
          <b>{fmtTok(run.metrics.outputTokens)}</b>
          {run.metrics.cacheReadTokens > 0 ? (
            <>
              {" · 回锅 "}
              <b>{fmtTok(run.metrics.cacheReadTokens)}</b>
            </>
          ) : null}
          {run.createdAtMs > 0 ? (
            <>
              {" · 下锅 "}
              <b>{formatDateTime(run.createdAtMs)}</b>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** 灶台请示（审批盒）。 */
function ApprovalBox({ runId, approval, props }: {
  runId: string;
  approval: { callId: string; toolName: string; reason?: string; decision: string };
  props: SessionViewProps;
}) {
  return (
    <div className="fd-askbox">
      <div className="fd-hd">灶 台 请 示 ？</div>
      <div className="fd-q">{prettyToolName(approval.toolName)}{approval.reason ? ` — ${firstLine(approval.reason, 90)}` : ""}</div>
      <div className="fd-acts">
        <button type="button" onClick={() => props.onApprove(runId, approval.callId, "allow")}>准了</button>
        <button type="button" className="fd-no" onClick={() => props.onApprove(runId, approval.callId, "deny")}>退了</button>
      </div>
    </div>
  );
}

/** 秒级时钟：独立小组件，重绘只落这一块 */
function StoveClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(t);
  }, []);
  const pad = (n: number) => String(n).padStart(2, "0");
  return <span>{`${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`}</span>;
}

export function FoodSessionView(props: SessionViewProps) {
  const { chat } = props;
  const runs = useMemo(() => chat.conversation.runs.filter((r) => !r.subagent), [chat.conversation.runs]);
  const run = props.selectedSessionRootRunId === null ? undefined : runs.find((r) => r.runId === props.selectedSessionRootRunId);
  const live = isLive(run);
  const [draft, setDraft] = useState("");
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

  const seq = run?.items.length ?? 0;
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [seq, runs.length]);

  const send = () => {
    const text = draft.trim();
    if (!text || live) return;
    props.onSend(text, chat.mode, chat.modelId, { attachActiveFile: false, attachSelection: false });
    setDraft("");
  };

  const modelLabel = chat.config?.models.find((m) => m.id === chat.modelId)?.label ?? chat.modelId;

  return (
    <div className="fd-page">
      <header className="fd-topbar">
        <span className="fd-brand">知 味 馆</span>
        <span className="fd-menu">
          宜：<b>开火 干饭 重构</b>　忌：<b>空腹画饼 硬编码</b>
        </span>
        <span className="fd-right">
          {modelLabel} · <StoveClock />
        </span>
      </header>

      <main className="fd-stream">
        {runs.length === 0 ? (
          <div className="fd-dish-hd">小店开张 —— 输入第一条消息，点第一道菜</div>
        ) : (
          runs.map((r, i) => (
            <DishBlock key={r.runId} run={r} index={i} props={props} expandedIds={expandedIds} toggle={toggle} />
          ))
        )}
        {live ? <div className="fd-rowline"><span className="fd-cat">打荷</span><span className="fd-tx is-reason">◉ 灶上忙着呢…</span></div> : null}
        <div ref={bottomRef} />
      </main>

      <footer className="fd-composer">
        <span className="fd-chopsticks">筷</span>
        <input
          value={draft}
          placeholder={live ? "菜未出锅，稍候……" : "点菜：想吃啥，直说……"}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") send();
          }}
        />
        <button type="button" onClick={send} disabled={live}>下 单</button>
      </footer>

      <div className="fd-statusbar">
        <span className="fd-yi">今日招牌：<b>{runs.length > 0 ? dishName(runs.length - 1) : "未开灶"}</b></span>
        <span>沙箱:{chat.sandboxScope}</span>
        <span className="fd-right">
          <span>炭火 · {runs.length} 道</span>
        </span>
      </div>
    </div>
  );
}
