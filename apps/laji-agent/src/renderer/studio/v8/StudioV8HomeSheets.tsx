/**
 * 入口页的六个参数弹层（风格 / 题材 / 画布 / 集数 / 选题库 / 技能）。
 *
 * 原型里是同一个 .mlayer 容器里六张 sheet 互斥显示，这里保持同样结构：
 * 只有一个管理 open 的父，sheet 自己只管草稿与提交。
 */

import { useMemo, useState } from "react";
import {
  V8_AUDIENCES,
  V8_EPISODE_COUNTS,
  V8_EPISODE_DURS,
  V8_FPS,
  V8_GENRES,
  V8_GENRE_TABS,
  V8_MARKETS,
  V8_PICKS,
  V8_PICK_TABS,
  V8_PLATFORMS,
  V8_RATIOS,
  V8_RESOLUTIONS,
  V8_SKILLS,
  V8_STYLES,
  V8_STYLE_TABS,
  type V8GenreCat,
  type V8PickCat,
  type V8PickItem,
  type V8Spec,
  type V8StyleCat,
  type V8StyleItem,
} from "./studioV8HomeData";

export type V8SheetKey = "style" | "genre" | "canvas" | "eps" | "pick" | "skills" | "ref";

type SheetProps = {
  sheet: V8SheetKey | null;
  spec: V8Spec;
  onClose: () => void;
  onSpec: (patch: Partial<V8Spec>) => void;
};

function SheetShell(props: {
  sheet: V8SheetKey | null;
  self: V8SheetKey;
  width: number;
  title: string;
  hint: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const open = props.sheet === props.self;
  return (
    <div className={`v8-mlayer${open ? " is-open" : ""}`}>
      <div className={`v8-mlayer-item${open ? " is-open" : ""}`}>
        <div className="v8-stm-veil" onClick={props.onClose} />
        <div className="v8-stm-sheet" style={{ width: `${props.width}px` }}>
          <div className="v8-stm-head">
            <h3>{props.title}</h3>
            <span>{props.hint}</span>
            <button type="button" className="v8-stm-x" aria-label="关闭" onClick={props.onClose} />
          </div>
          {props.children}
        </div>
      </div>
    </div>
  );
}

function SheetFoot(props: {
  tip: string;
  okText: string;
  onClose: () => void;
  onOk: () => void;
}) {
  return (
    <div className="v8-stm-foot">
      <span className="v8-tip">{props.tip}</span>
      <button type="button" className="v8-ghost-btn" onClick={props.onClose}>
        取消
      </button>
      <button type="button" className="v8-primary-btn" onClick={props.onOk}>
        {props.okText}
      </button>
    </div>
  );
}

export function V8StyleSheet(props: SheetProps) {
  const [cat, setCat] = useState<V8StyleCat | "official">("official");
  const [draft, setDraft] = useState(props.spec.style);

  const list = useMemo(
    () =>
      V8_STYLES.filter((s) =>
        cat === "official" ? s.cat !== "mine" : cat === "mine" ? s.cat === "mine" : s.cat === cat,
      ),
    [cat],
  );

  return (
    <SheetShell
      sheet={props.sheet}
      self="style"
      width={790}
      title="风格"
      hint="锁定后资产、分镜、出片共用同一套质感与色彩曲线"
      onClose={props.onClose}
    >
      <div className="v8-stm-tabs">
        {V8_STYLE_TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            className={cat === t.key ? "is-on" : undefined}
            onClick={() => setCat(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="v8-stm-body">
        <div className="v8-stm-grid s">
          {list.map((s) => (
            <StyleCard key={s.name} item={s} selected={draft === s.name} onPick={() => setDraft(s.name)} />
          ))}
        </div>
      </div>
      <SheetFoot
        tip="换风格不会重算剧本、不动已排的分镜"
        okText="应用风格"
        onClose={props.onClose}
        onOk={() => {
          props.onSpec({ style: draft });
          props.onClose();
        }}
      />
    </SheetShell>
  );
}

function StyleCard(props: { item: V8StyleItem; selected: boolean; onPick: () => void }) {
  return (
    <button type="button" className={`v8-sm-card${props.selected ? " is-sel" : ""}`} onClick={props.onPick}>
      <span
        className="v8-sm-thumb"
        style={{
          backgroundImage: `url(${props.item.thumb})`,
          filter: props.item.filter,
        }}
      />
      <span className="v8-sm-name">{props.item.name}</span>
      <span className="v8-sm-desc">{props.item.desc}</span>
    </button>
  );
}

export function V8GenreSheet(props: SheetProps) {
  const [cat, setCat] = useState<V8GenreCat | "all">("all");
  const [q, setQ] = useState("");
  const [draft, setDraft] = useState<readonly string[]>(props.spec.genres);

  const list = useMemo(
    () =>
      V8_GENRES.filter(
        (g) => (cat === "all" || g.cat === cat) && (q.length === 0 || g.name.includes(q)),
      ),
    [cat, q],
  );

  const toggle = (name: string) =>
    setDraft((prev) => (prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name]));

  return (
    <SheetShell
      sheet={props.sheet}
      self="genre"
      width={780}
      title="题材"
      hint="记在项目上做筛选口径，不改剧本与分镜"
      onClose={props.onClose}
    >
      <div className="v8-stm-tabs">
        {V8_GENRE_TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            className={cat === t.key ? "is-on" : undefined}
            onClick={() => setCat(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="v8-stm-body">
        <label className="v8-stm-search">
          <input
            type="text"
            placeholder="搜索题材，如「追妻」「无限流」"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </label>
        <div className="v8-stm-grid g">
          {list.map((g) => (
            <button
              key={g.name}
              type="button"
              className={`v8-g-tag${draft.includes(g.name) ? " is-sel" : ""}`}
              onClick={() => toggle(g.name)}
            >
              {g.name}
            </button>
          ))}
        </div>
      </div>
      <SheetFoot
        tip={`已选 ${draft.length} 个 · 超过 3 个会稀释主线，建议 1–2 个`}
        okText="应用题材"
        onClose={props.onClose}
        onOk={() => {
          props.onSpec({ genres: draft });
          props.onClose();
        }}
      />
    </SheetShell>
  );
}

export function V8CanvasSheet(props: SheetProps) {
  const [ratio, setRatio] = useState(props.spec.ratio);
  const [res, setRes] = useState(props.spec.res);
  const [fps, setFps] = useState(props.spec.fps);

  return (
    <SheetShell
      sheet={props.sheet}
      self="canvas"
      width={660}
      title="画布"
      hint="出片比例、分辨率与帧率，后期按这个套底"
      onClose={props.onClose}
    >
      <div className="v8-stm-body">
        <div className="v8-stm-sub" style={{ marginTop: "2px" }}>
          画面比例 / 投放位
        </div>
        <div className="v8-stm-grid c">
          {V8_RATIOS.map((r) => (
            <button
              key={r.ratio}
              type="button"
              className={`v8-cv-card${ratio === r.ratio ? " is-sel" : ""}`}
              onClick={() => setRatio(r.ratio)}
            >
              <span className="v8-cv-box" style={{ width: `${r.w}px`, height: `${r.h}px` }} />
              <span className="v8-cv-name">{r.ratio}</span>
              <span className="v8-cv-sub">{r.sub}</span>
            </button>
          ))}
        </div>
        <div className="v8-stm-sub">分辨率</div>
        <div className="v8-stm-seg">
          {V8_RESOLUTIONS.map((r) => (
            <button
              key={r.key}
              type="button"
              className={res === r.key ? "is-on" : undefined}
              onClick={() => setRes(r.key)}
            >
              {r.label}
            </button>
          ))}
        </div>
        <div className="v8-stm-sub">帧率</div>
        <div className="v8-stm-seg">
          {V8_FPS.map((f) => (
            <button
              key={f.key}
              type="button"
              className={fps === f.key ? "is-on" : undefined}
              onClick={() => setFps(f.key)}
            >
              {f.label}
            </button>
          ))}
        </div>
        <div className="v8-stm-note">
          这里选的是交付分辨率；采样档在「设置 → 视频优化」里定（默认 720P），改分辨率只改出片尺寸，不改构图。草稿 / 定稿在「设定」屏里选。
        </div>
      </div>
      <SheetFoot
        tip="竖屏短剧默认 9:16 · 1080P · 30fps"
        okText="应用画布"
        onClose={props.onClose}
        onOk={() => {
          props.onSpec({ ratio, res, fps });
          props.onClose();
        }}
      />
    </SheetShell>
  );
}

export function V8EpsSheet(props: SheetProps) {
  const [episodes, setEpisodes] = useState(props.spec.episodes);
  const [episodeSec, setEpisodeSec] = useState(props.spec.episodeSec);
  const [market, setMarket] = useState(props.spec.market);
  const [audience, setAudience] = useState(props.spec.audience);
  const [platform, setPlatform] = useState(props.spec.platform);

  return (
    <SheetShell
      sheet={props.sheet}
      self="eps"
      width={580}
      title="集数与投放"
      hint="拆几集、每集多长、投给谁、先发哪个平台"
      onClose={props.onClose}
    >
      <div className="v8-stm-body">
        <div className="v8-stm-sub" style={{ marginTop: "2px" }}>
          集数
        </div>
        <div className="v8-stm-seg">
          {V8_EPISODE_COUNTS.map((n) => (
            <button
              key={n}
              type="button"
              className={episodes === n ? "is-on" : undefined}
              onClick={() => setEpisodes(n)}
            >
              {n} 集
            </button>
          ))}
        </div>
        <div className="v8-stm-sub">单集时长</div>
        <div className="v8-stm-seg">
          {V8_EPISODE_DURS.map((d) => (
            <button
              key={d}
              type="button"
              className={episodeSec === d ? "is-on" : undefined}
              onClick={() => setEpisodeSec(d)}
            >
              {d}s
            </button>
          ))}
        </div>
        <div className="v8-stm-sub">投放市场</div>
        <div className="v8-stm-seg">
          {V8_MARKETS.map((m) => (
            <button
              key={m}
              type="button"
              className={market === m ? "is-on" : undefined}
              onClick={() => setMarket(m)}
            >
              {m}
            </button>
          ))}
        </div>
        <div className="v8-stm-sub">受众</div>
        <div className="v8-stm-seg">
          {V8_AUDIENCES.map((a) => (
            <button
              key={a}
              type="button"
              className={audience === a ? "is-on" : undefined}
              onClick={() => setAudience(a)}
            >
              {a}
            </button>
          ))}
        </div>
        <div className="v8-stm-sub">首发平台</div>
        <div className="v8-stm-seg">
          {V8_PLATFORMS.map((p) => (
            <button
              key={p}
              type="button"
              className={platform === p ? "is-on" : undefined}
              onClick={() => setPlatform(p)}
            >
              {p}
            </button>
          ))}
        </div>
      </div>
      <SheetFoot
        tip="改集数会重写分集大纲，已成稿的正文保留"
        okText="确定"
        onClose={props.onClose}
        onOk={() => {
          props.onSpec({ episodes, episodeSec, market, audience, platform });
          props.onClose();
        }}
      />
    </SheetShell>
  );
}

export function V8PickSheet(props: SheetProps & { onPick: (item: V8PickItem) => void }) {
  const [cat, setCat] = useState<V8PickCat | "all">("all");
  const [draft, setDraft] = useState<V8PickItem | null>(null);

  const list = useMemo(
    () => V8_PICKS.filter((p) => cat === "all" || p.cat === cat),
    [cat],
  );

  return (
    <SheetShell
      sheet={props.sheet}
      self="pick"
      width={840}
      title="剧本选题库"
      hint="挑一个设定直接开写，剧本与分镜一起生成"
      onClose={props.onClose}
    >
      <div className="v8-stm-tabs">
        {V8_PICK_TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            className={cat === t.key ? "is-on" : undefined}
            onClick={() => setCat(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="v8-stm-body">
        <div className="v8-stm-grid" style={{ gridTemplateColumns: "repeat(3,1fr)", gap: "11px" }}>
          {list.map((p) => (
            <button
              key={p.title}
              type="button"
              className={`v8-pk-card${draft?.title === p.title ? " is-sel" : ""}`}
              onClick={() => setDraft(p)}
            >
              <span className="v8-pk-th" style={{ backgroundImage: `url(${p.thumb})` }} />
              <span className="v8-pk-tx">
                <b>{p.title}</b>
                <i>{p.logline}</i>
                <span className="v8-pk-tags">
                  {p.tags.map((tag) => (
                    <u key={tag}>{tag}</u>
                  ))}
                </span>
              </span>
            </button>
          ))}
        </div>
      </div>
      <SheetFoot
        tip="选题只给骨架，台词和分镜按你的风格重写"
        okText="用这个选题"
        onClose={props.onClose}
        onOk={() => {
          if (draft !== null) props.onPick(draft);
          props.onClose();
        }}
      />
    </SheetShell>
  );
}

export function V8SkillsSheet(
  props: SheetProps & { skills: readonly string[]; onSkills: (names: string[]) => void },
) {
  const [draft, setDraft] = useState<readonly string[]>(props.skills);

  const toggle = (name: string) =>
    setDraft((prev) => (prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name]));

  return (
    <SheetShell
      sheet={props.sheet}
      self="skills"
      width={540}
      title="技能"
      hint="挂在本项目上，每次对话自动带上"
      onClose={props.onClose}
    >
      <div className="v8-stm-body v8-sk-list">
        {V8_SKILLS.map((s) => (
          <button
            key={s.name}
            type="button"
            className={`v8-sk-row${draft.includes(s.name) ? " is-on" : ""}`}
            onClick={() => toggle(s.name)}
          >
            <span>
              <b>{s.name}</b>
              <i>{s.desc}</i>
            </span>
            <span className="v8-sw" />
          </button>
        ))}
      </div>
      <SheetFoot
        tip={`已开 ${draft.length} 个`}
        okText="保存"
        onClose={props.onClose}
        onOk={() => {
          props.onSkills([...draft]);
          props.onClose();
        }}
      />
    </SheetShell>
  );
}

/** 复刻用的参考来源：贴一条链接，或从自己的片子里挑一条。 */
export function V8RefSheet(
  props: SheetProps & {
    projects: readonly { id: string; title: string; sub: string; thumb: string }[];
    onPick: (ref: string) => void;
  },
) {
  const [text, setText] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const ref = (picked ?? text).trim();

  const take = (value: string) => {
    props.onPick(value);
    setText("");
    setPicked(null);
  };

  return (
    <SheetShell
      sheet={props.sheet}
      self="ref"
      width={560}
      title="参考来源"
      hint="复刻只借节奏和结构，人物、台词、场景全部重写"
      onClose={props.onClose}
    >
      <div className="v8-stm-body">
        <label className="v8-ref-in">
          <span>链接 / 片名</span>
          <input
            value={text}
            placeholder="https://… 或 “《女巫的药》那种节奏”"
            onChange={(e) => {
              setText(e.target.value);
              setPicked(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && text.trim() !== "") take(text.trim());
            }}
          />
        </label>

        {props.projects.length > 0 ? (
          <>
            <div className="v8-ref-h">或者从我的短剧里挑一条</div>
            <div className="v8-ref-list">
              {props.projects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`v8-ref-row${picked === p.title ? " is-on" : ""}`}
                  onClick={() => {
                    setPicked(p.title);
                    setText("");
                  }}
                >
                  <span className="v8-ref-th" style={{ backgroundImage: `url(${p.thumb})` }} />
                  <span className="v8-ref-tx">
                    <b>{p.title}</b>
                    <i>{p.sub}</i>
                  </span>
                </button>
              ))}
            </div>
          </>
        ) : (
          <p className="v8-ref-none">我的短剧里还没作品，先在上面贴一个链接。</p>
        )}
      </div>
      <div className="v8-stm-foot">
        <span className="v8-tip">{ref === "" ? "还没选参考" : `参考：${ref}`}</span>
        <button type="button" className="v8-ghost-btn" onClick={props.onClose}>
          取消
        </button>
        <button
          type="button"
          className="v8-primary-btn"
          disabled={ref === ""}
          onClick={() => take(ref)}
        >
          用这个参考
        </button>
      </div>
    </SheetShell>
  );
}
