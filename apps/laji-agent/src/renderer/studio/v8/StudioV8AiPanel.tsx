import { useEffect, useRef, useState } from "react";
import { studioDispatch, studioDispatchReady } from "../../studio-bridge";

/** 技能格子：点了先把一句可直接改的话填进输入框，不偷偷发出去。 */
interface Skill {
  id: string;
  name: string;
  hint: string;
  prompt: string;
}

const SKILLS: Skill[] = [
  {
    id: "split",
    name: "拆本集分镜",
    hint: "按节奏切镜，落进 04 分镜",
    prompt: "把本集剧本拆成分镜：按场景切，每镜一句可生成的画面描述，标出景别和时长。",
  },
  {
    id: "cast",
    name: "建角色卡",
    hint: "外貌 / 服装 / 口癖，跨集固定",
    prompt: "从本集剧本里认出主要角色，给每人写一张角色卡：年龄段、外貌、固定服装、口癖、和其他人的关系。",
  },
  {
    id: "next",
    name: "续写下一集",
    hint: "接住本集结尾的钩子",
    prompt: "按本集的语感和人物关系，续写第下一集：开头 3 秒要抓人，中段留一个反转，结尾留钩子。",
  },
  {
    id: "style",
    name: "配定妆提示词",
    hint: "同一张脸，换场景换机位",
    prompt: "给主要角色写定妆提示词：正面半身、统一光线和背景，保证跨镜头是同一张脸。",
  },
  {
    id: "check",
    name: "查连贯性",
    hint: "人物 / 道具 / 时间线对不上",
    prompt: "检查本集和已写各集之间的连贯性：人物称呼、服装、道具、时间线，列出冲突处和改法。",
  },
  {
    id: "doctor",
    name: "剧本医生",
    hint: "哪里拖、哪里平、哪里能砍",
    prompt: "当剧本医生，指出本集哪里拖节奏、哪句台词不像人说的话、哪场可以删，给具体改法。",
  },
];

interface Msg {
  id: number;
  role: "me" | "ai" | "sys";
  text: string;
}

interface Props {
  /** 当前集名，作为默认带上的一段上下文。 */
  episodeTitle: string;
  /** 当前停在哪个工作步骤，让模型知道人在看什么。 */
  stepLabel: string;
  /** 右栏选中的那一镜；有它就把 brief 一起带过去。 */
  shotBrief?: string;
  onSay?: (text: string) => void;
  /** 调试与截图用：直接以打开态挂载。 */
  defaultOpen?: boolean;
}

export function StudioV8AiPanel({ episodeTitle, stepLabel, shotBrief, onSay, defaultOpen }: Props) {
  const [open, setOpen] = useState(defaultOpen === true);
  const [draft, setDraft] = useState("");
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [busy, setBusy] = useState(false);
  const seq = useRef(1);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const flowRef = useRef<HTMLDivElement | null>(null);

  const ctx = [episodeTitle, stepLabel, shotBrief === undefined ? "" : `当前镜：${shotBrief}`].filter(
    (s) => s.trim() !== "",
  );

  useEffect(() => {
    if (!open) return;
    const el = flowRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [msgs, open]);

  function push(role: Msg["role"], text: string) {
    const id = seq.current++;
    setMsgs((m) => [...m, { id, role, text }]);
  }

  async function send(raw: string) {
    const text = raw.trim();
    if (text === "" || busy) return;
    push("me", text);
    setDraft("");
    if (!studioDispatchReady()) {
      push("sys", "会话还没接上，这条没发出去。先把话留着，等聊天窗口就绪再发一遍。");
      onSay?.("还没接上会话，这条没发出去");
      return;
    }
    setBusy(true);
    const res = await studioDispatch({ text: `【短剧工作台】${stepLabel}｜${episodeTitle}\n${text}` });
    setBusy(false);
    if (res.ok) {
      push("ai", res.reply ?? "已交给会话，进度在对话里看。");
    } else {
      push("sys", res.error ?? "没发出去");
      onSay?.(res.error ?? "没发出去");
    }
  }

  if (!open) {
    return (
      <button className="v8-ai-fab" onClick={() => setOpen(true)} title="与 AI 对话">
        <i>✦</i>与 AI 对话
      </button>
    );
  }

  return (
    <section className="v8-ai-dock" aria-label="与 AI 对话">
      <header className="v8-ai-head">
        <b>新对话</b>
        <span className="v8-ai-ctx">{episodeTitle}</span>
        <button className="v8-ai-x" onClick={() => setOpen(false)} title="收起">
          ×
        </button>
      </header>

      <div className="v8-ai-flow" ref={flowRef}>
        {msgs.length === 0 ? (
          <>
            <p className="v8-ai-lead">我能直接改这份稿子和分镜。挑一个开始，或者自己说。</p>
            <div className="v8-ai-grid">
              {SKILLS.map((s) => (
                <button
                  key={s.id}
                  className="v8-ai-skill"
                  onClick={() => {
                    setDraft(s.prompt);
                    inputRef.current?.focus();
                  }}
                >
                  <b>{s.name}</b>
                  <span>{s.hint}</span>
                </button>
              ))}
            </div>
          </>
        ) : (
          msgs.map((m) => (
            <div key={m.id} className={`v8-ai-msg is-${m.role}`}>
              {m.role === "sys" ? <i>⚑</i> : null}
              <p>{m.text}</p>
            </div>
          ))
        )}
      </div>

      <div className="v8-ai-box">
        {msgs.length > 0 ? (
          <div className="v8-ai-chips">
            {ctx.map((c) => (
              <span key={c} className="v8-ai-chip">
                {c}
              </span>
            ))}
            <button className="v8-ai-skill-mini" onClick={() => setMsgs([])}>
              技能
            </button>
          </div>
        ) : null}
        <textarea
          ref={inputRef}
          className="v8-ai-input"
          rows={3}
          value={draft}
          placeholder="描述你要的改动，回车发送"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send(draft);
            }
          }}
        />
        <div className="v8-ai-tools">
          <button className="v8-ai-tool" disabled title="素材附件">
            ＋素材
          </button>
          <button className="v8-ai-tool" disabled title="技能">
            技能
          </button>
          <button className="v8-ai-tool" disabled title="模型">
            模型
          </button>
          <button
            className="v8-ai-send"
            disabled={busy || draft.trim() === ""}
            onClick={() => void send(draft)}
          >
            {busy ? "发送中…" : "发送"}
          </button>
        </div>
        <p className="v8-ai-note">内容由 AI 生成，请检查后使用</p>
      </div>
    </section>
  );
}
