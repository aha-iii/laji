/**
 * 创造模式 · Agent 模式的「舞台」。
 *
 * 对齐 docs/prototypes 里的剧场版：主区是分镜板（真实 job 数据），右栏是拍摄日志
 * （从会话时间线抽出来的纯文本流），底部一条输入。
 *
 * 设计边界：
 *   - 只读渲染。舞台不新造状态，全部来自 store 的 jobs 与 `SessionViewProps.chat`；
 *   - 「对话」标签页原样挂内置 `ChatView`，审批卡 / 计划卡 / 工具卡一个不少，
 *     所以舞台再简陋也不会把功能弄丢；
 *   - 没有 job 时给空态，不编造进度和镜头。
 */

import { useMemo, useRef, useState } from "react";

import type { SendOptions } from "@laji/client-core/shared/messages";
import type { UiMode } from "@laji/client-core/shared/model";
import type { SessionViewProps } from "@laji/ui/session-view-types";

import { ChatView } from "../components/ChatView";
import { ResultPreview } from "./StudioMedia";
import type { StudioJob } from "./store";

/** 和 StudioSessionView 保持同一份：舞台不附带活动文件/选区。 */
const NO_ATTACH = { attachActiveFile: false, attachSelection: false } as const;

/** 舞台只铺一屏，更多的去创作台看全套。 */
const BOARD_LIMIT = 8;
/** 日志留最近几条，够看清「它在干什么」就行。 */
const LOG_LIMIT = 24;

type LogEntry = { key: string; at: string; kind: "user" | "say" | "tool" | "err"; text: string; meta?: string };

function hhmm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function cut(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function dur(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * 会话时间线 → 日志行。
 *
 * 只认四种：用户说的话、助手说的话、工具调用、错误。别的 item（推理中、上下文压缩、
 * 文件变更）在舞台这条窄栏里没有信息量，直接略过 —— 要点开看就去「对话」。
 */
function buildLog(conversation: SessionViewProps["chat"]["conversation"]): LogEntry[] {
  const out: LogEntry[] = [];
  const runs = conversation.runs.slice(-4);
  for (const run of runs) {
    const at = hhmm(run.createdAtMs);
    if (run.prompt.trim() !== "") {
      out.push({ key: `${run.runId}-you`, at, kind: "user", text: cut(run.prompt, 72) });
    }
    for (const item of run.items) {
      if (item.kind === "assistant") {
        if (item.text.trim() !== "") out.push({ key: item.id, at, kind: "say", text: cut(item.text, 88) });
        continue;
      }
      if (item.kind === "tool") {
        out.push({
          key: item.id,
          at,
          kind: item.state === "failed" ? "err" : "tool",
          text: item.toolName,
          meta: item.state === "ok" ? dur(item.durationMs) : item.state,
        });
        continue;
      }
      if (item.kind === "error") {
        out.push({ key: item.id, at, kind: "err", text: cut(item.message, 72) });
      }
    }
  }
  return out.slice(-LOG_LIMIT);
}

const STATUS_LABEL: Record<StudioJob["status"], string> = {
  running: "RUN",
  done: "DONE",
  failed: "FAILED",
  canceled: "STOP",
  interrupted: "中断",
};

const STATUS_TONE: Record<StudioJob["status"], string> = {
  running: "run",
  done: "ok",
  failed: "bad",
  canceled: "off",
  interrupted: "off",
};

export function StudioAgentStage(props: {
  session: SessionViewProps;
  jobs: readonly StudioJob[];
  genMode: string;
  ratio: string;
  resolution: string;
  durationSec: number;
  modelLabel: string;
  onSend: (text: string, mode: UiMode, modelId: string, options: SendOptions) => void;
}) {
  const { session, jobs } = props;
  const [tab, setTab] = useState<"stage" | "chat">("stage");
  const [draft, setDraft] = useState("");
  const promptRef = useRef<HTMLTextAreaElement>(null);

  const log = useMemo(() => buildLog(session.chat.conversation), [session.chat.conversation]);
  const running = jobs.find((j) => j.status === "running");
  const hero = running ?? jobs[0];
  const heroIndex = hero === undefined ? jobs.length + 1 : jobs.indexOf(hero) + 1;
  const board = jobs.slice(0, BOARD_LIMIT);
  const doneCount = jobs.filter((j) => j.status === "done").length;

  const canSend = draft.trim() !== "" && !session.chat.sending;
  const submit = () => {
    if (!canSend) return;
    props.onSend(draft.trim(), session.chat.mode, session.chat.modelId, NO_ATTACH);
    setDraft("");
    // 发完留在舞台：右栏「拍摄日志」就是给这件事准备的，跳走反而把这一页丢了。
    // 要审批 / 看工具明细时，用户自己点「打开完整对话」。
  };

  if (tab === "chat") {
    return (
      <div className="sa-root is-chat">
        <div className="sa-tabs">
          <button type="button" className="sa-tab" onClick={() => setTab("stage")}>
            ← 舞台
          </button>
          <span className="sa-tabs-note">对话</span>
        </div>
        <div className="sa-chat">
          <ChatView {...session} onSend={props.onSend} />
        </div>
      </div>
    );
  }

  return (
    <div className="sa-root">
      <section className="sa-stage">
        <div className="sa-canvas">
          <div className={`sa-hero${running === undefined ? "" : " is-run"}`}>
            <div className="sa-hero-media">
              {hero?.relPath === undefined ? null : <ResultPreview rel={hero.relPath} />}
              <div className="sa-hero-shade" />
            </div>
            <div className="sa-hero-top">
              <b>{hero === undefined ? "主镜" : `SHOT ${String(heroIndex).padStart(2, "0")}`}</b>
              <span>·</span>
              <span>{hero === undefined ? "待拍" : props.genMode}</span>
              {running === undefined ? null : <em className="sa-live">生成中</em>}
            </div>
            <div className="sa-hero-info">
              <div>
                <h2>{hero === undefined ? "这一页还没有出过镜" : cut(hero.prompt, 48)}</h2>
                <p>
                  {hero === undefined
                    ? "在下面说一句想要什么，Agent 先给方案，再逐镜往下推。"
                    : `${hero.model} · ${hero.ratio} · ${hero.res}${hero.kind === "image" ? "" : ` · ${hero.secs}s`}`}
                </p>
              </div>
              <div className="sa-hero-acts">
                <button type="button" className="sa-btn" onClick={() => setTab("chat")}>
                  在对话里改
                </button>
                <button
                  type="button"
                  className="sa-btn is-primary"
                  onClick={() => {
                    promptRef.current?.focus();
                  }}
                >
                  下一镜
                </button>
              </div>
            </div>
            {running === undefined ? null : (
              <div className="sa-hero-gen">
                <i />
              </div>
            )}
          </div>

          <div className="sa-params">
            <span className="sa-prm">
              模式 <b>{props.genMode}</b>
            </span>
            <span className="sa-prm">
              画幅 <b>{props.ratio}</b>
            </span>
            <span className="sa-prm">
              分辨率 <b>{props.resolution}</b>
            </span>
            <span className="sa-prm">
              单镜 <b>{props.durationSec}s</b>
            </span>
            <span className="sa-prm">
              模型 <b>{props.modelLabel}</b>
            </span>
            <span className="sa-sp" />
            <span className="sa-note">参数在创作台改 · 舞台只读</span>
          </div>

          <div className="sa-board-head">
            <h3>分镜板</h3>
            <span className="sa-count">
              {jobs.length === 0 ? "0" : Math.min(jobs.length, BOARD_LIMIT)} / {jobs.length} 条
            </span>
            <span className="sa-sp" />
            {jobs.length > BOARD_LIMIT ? <span className="sa-more">其余在创作台 ›</span> : null}
          </div>

          <div className={`sa-board${jobs.length === 0 ? " is-empty" : ""}`}>
            {jobs.length === 0 ? (
              <button type="button" className="sa-board-empty" onClick={() => promptRef.current?.focus()}>
                <b>分镜板还是空的</b>
                <span>说一句想要什么，Agent 先出方案；确认之后每一镜都会落在这一格里。</span>
              </button>
            ) : (
              <>
                {board.map((job, i) => (
                  <article key={job.id} className={`sa-shot is-${STATUS_TONE[job.status]}${job === hero ? " is-sel" : ""}`}>
                    <div className="sa-shot-media">
                      {job.relPath === undefined ? null : <ResultPreview rel={job.relPath} />}
                    </div>
                    <span className="sa-shot-no">SHOT {String(i + 1).padStart(2, "0")}</span>
                    <span className={`sa-shot-st is-${STATUS_TONE[job.status]}`}>{STATUS_LABEL[job.status]}</span>
                    <div className="sa-shot-meta">
                      <b>{cut(job.prompt, 16)}</b>
                      <span>{job.kind === "image" ? job.res : `${job.secs}s`}</span>
                    </div>
                    {job.status === "running" ? (
                      <div className="sa-shot-gen">
                        <i />
                      </div>
                    ) : null}
                  </article>
                ))}
                <button type="button" className="sa-shot is-add" onClick={() => promptRef.current?.focus()}>
                  <b>＋ 新镜头</b>
                </button>
              </>
            )}
          </div>

          <div className="sa-status">
            <span className={`sa-dot${running === undefined ? "" : " is-live"}`} />
            {running === undefined
              ? `队列空闲 · 已完成 ${doneCount} 条`
              : `SHOT ${String(heroIndex).padStart(2, "0")} 生成中 · 队列 ${Math.max(0, jobs.filter((j) => j.status !== "done" && j.status !== "failed").length - 1)} 条`}
            <span className="sa-sp" />
            <i>舞台只显示最近 {BOARD_LIMIT} 条 · 完整记录在「对话」</i>
          </div>
        </div>

        <aside className="sa-rail">
          <div className="sa-panel">
            <div className="sa-panel-head">
              <span className={`sa-dot${session.chat.sending ? " is-live" : ""}`} />
              拍摄日志
              <em>{session.chat.sending ? "进行中" : "空闲"}</em>
            </div>
            <div className="sa-log">
              {log.length === 0 ? (
                <div className="sa-log-empty">
                  还没有对话记录。
                  <br />
                  说一句要什么，这里会按时间列出它做了什么。
                </div>
              ) : (
                log.map((row) => (
                  <div key={row.key} className={`sa-lg is-${row.kind}`}>
                    <span className="sa-lg-t">{row.at}</span>
                    <span className="sa-lg-i" />
                    <span className="sa-lg-x">
                      {row.text}
                      {row.meta === undefined ? null : <i>{row.meta}</i>}
                    </span>
                  </div>
                ))
              )}
            </div>
            <button type="button" className="sa-log-more" onClick={() => setTab("chat")}>
              打开完整对话 ›
            </button>
          </div>
        </aside>
      </section>

      <div className="sa-dock">
        <div className="sa-comp">
          <span className="sa-comp-ic">✦</span>
          <textarea
            ref={promptRef}
            rows={1}
            className="sa-comp-input"
            value={draft}
            placeholder="说一句想要什么：改这一镜、加一个镜头、把雨再大一点…"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <span className="sa-kbd">↵</span>
          <button type="button" className="sa-go" disabled={!canSend} onClick={submit}>
            {session.chat.sending ? "运行中" : "发送"}
          </button>
        </div>
      </div>
    </div>
  );
}