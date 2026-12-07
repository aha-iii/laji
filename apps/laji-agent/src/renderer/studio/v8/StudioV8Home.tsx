/**
 * 短剧入口页 v8（原型 index.html 的 .sh-page 段）。
 *
 * 只做界面：参数选择、正文输入、att 引用、六个弹层、模式切换都在本地，
 * 「开始创作」把结果交给外部——入口页不关心生成流程。
 */

import { useEffect, useRef, useState } from "react";
import {
  V8CanvasSheet,
  V8EpsSheet,
  V8GenreSheet,
  V8PickSheet,
  V8RefSheet,
  V8SkillsSheet,
  V8StyleSheet,
  type V8SheetKey,
} from "./StudioV8HomeSheets";
import { V8GenBar, type V8Gen, type V8GenRef } from "./StudioV8GenBar";
import { V8ConfirmModal } from "./StudioV8Modals";
import { usePasteIn } from "./usePasteIn";
import { VideoThumb } from "../StudioMedia";
import {
  V8_DEFAULT_SPEC,
  V8_THUMBS,
  specSummary,
  type V8PickItem,
  type V8Recipe,
  type V8Spec,
} from "./studioV8HomeData";

export type V8HomeMode = "create" | "upload" | "redraw" | "canvas";

/** 能直接读成文本的文稿：其余格式先转成文本，不假装能解析。 */
const TEXT_DOC = /\.(txt|md|markdown|srt|json)$/i;
/** zip 不是文稿，是一整个项目包：剧本、角色、场景、道具、设定一起进来。 */
const ZIP_DOC = /\.zip$/i;
const MAX_DOC_BYTES = 2 * 1024 * 1024;

type V8Doc = { name: string; text: string };

const MODE_TEXT: readonly { key: V8HomeMode; label: string }[] = [
  { key: "create", label: "创作" },
  { key: "upload", label: "上传剧本" },
  { key: "redraw", label: "转绘" },
  { key: "canvas", label: "短剧画布" },
];

/** 空态提示：只提示怎么写，不预填正文——预填会被当成真需求直接提交。 */
const PROMPT_PH = "谁、在哪儿、出了什么事";

export type V8HomeProject = {
  id: string;
  title: string;
  sub: string;
  thumb: string;
  /** 封面是图还是片：片得用视频缩略，不能直接当背景图使。 */
  thumbKind?: "image" | "video";
  pct: number;
  eps: string;
  /** 已置顶：卡片右上带个小锛，菜单里变成「取消置顶」。 */
  pinned?: boolean;
};

export type V8HomeProps = {
  projects: readonly V8HomeProject[];
  /** 生成设置由工作台持有：首页只改，不另存一份，出片用的就是这份。 */
  gen: V8Gen;
  onGen: (patch: Partial<V8Gen>) => void;
  refs: readonly V8GenRef[];
  onPickRefs: () => void;
  /** 粘贴/拖进来的图（没有磁盘路径）：交给上层落素材、加进参考。 */
  onIngestRefs?: (files: readonly File[]) => void;
  onRemoveRef: (rel: string) => void;
  onStart: (payload: {
    prompt: string;
    spec: V8Spec;
    skills: readonly string[];
    gen: V8Gen;
  }) => void;
  onOpenStudio: () => void;
  /** 点项目卡：进那一部自己的详情。 */
  onOpenProject: (id: string) => void;
  /** 新建一部空短剧再进去。 */
  onNewProject: () => void;
  /** 卡片菜单：改名字。空名字不提交，交回原值。 */
  onRenameProject: (id: string, name: string) => void;
  /** 置顶 / 取消置顶。首页列表按置顶时间排，置顶的就是头一张。 */
  onPinProject: (id: string, on: boolean) => void;
  /** 删掉这部（连同它的集、分镜、正文）。 */
  onRemoveProject: (id: string) => void;
  /** 首页拖/选的 zip：这是一整部新剧，不是往当前剧里塞。 */
  onPackNew?: (files: readonly File[]) => void;
  /** 卡片菜单「更新剧本」：选一个包铺进这部剧。 */
  onPackUpdate?: (id: string) => void;
  onOpenTools: () => void;
  /** 去当前这一页的短剧画布（分镜排版、连镜头、局部重绘）。 */
  onOpenCanvas: () => void;
};

export function StudioV8Home(props: V8HomeProps) {
  const [mode, setMode] = useState<V8HomeMode>("create");
  const [prompt, setPrompt] = useState<string>("");
  const [spec, setSpec] = useState<V8Spec>(V8_DEFAULT_SPEC);
  const [skills, setSkills] = useState<readonly string[]>(["短剧写作", "分镜脚本"]);
  const [atts, setAtts] = useState<readonly string[]>([]);
  const [pop, setPop] = useState<"at" | null>(null);
  const [sheet, setSheet] = useState<V8SheetKey | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  /** 项目卡上的「⋯」菜单：记跳到哪一张、菜单盖在哪。 */
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  /** 删除要点弹框确认：菜单里一下手滑就没了，问一句再删。 */
  const [delAsk, setDelAsk] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);

  const promptRef = useRef<HTMLParagraphElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  /** 等参考选的起手式（复刻）：弹层选完再回填正文。 */
  const [pendingRecipe, setPendingRecipe] = useState<V8Recipe | null>(null);
  /** 已经读进来的文稿：开工时拼在正文后面，不动用户手写的那一段。 */
  const [docs, setDocs] = useState<readonly V8Doc[]>([]);
  const summary = specSummary(spec);

  useEffect(() => {
    if (toast === null) return;
    const timer = setTimeout(() => setToast(null), 2100);
    return () => clearTimeout(timer);
  }, [toast]);

  /**
   * 进首页就把光标放进输入区：这是「写一句话开工」的页面，光标默认在别处
   * 会让人以为要先点一下那块占位文案才能打字。
   */
  useEffect(() => {
    promptRef.current?.focus();
  }, []);
  const say = (text: string) => setToast(text);

  /** 改名提交：空名不提交，直接退回原名字——比弹一个「名字不能为空」清楚。 */
  const commitRename = () => {
    if (renaming === null) return;
    const name = renaming.name.trim();
    if (name !== "") props.onRenameProject(renaming.id, name);
    setRenaming(null);
  };

  const patchSpec = (patch: Partial<V8Spec>) => setSpec((prev) => ({ ...prev, ...patch }));

  const writePrompt = (text: string) => {
    setPrompt(text);
    if (promptRef.current !== null) promptRef.current.textContent = text;
  };

  const addAtt = (text: string) => {
    setAtts((prev) => (prev.includes(text) ? prev : [...prev, text]));
    setPop(null);
  };

  /**
   * 收文件：文本读成文稿，zip 当项目包整包交出去，图片音视频进参考位。
   *
   * 这三个 tab 共用这一个入口，所以不能按当前 tab 拦格式：停在「上传剧本」时
   * 拖一个包进来，用户期待的是整包生效，而不是被告知这里只收 txt。
   */
  const ingest = async (files: readonly File[]) => {
    if (files.length === 0) return;
    const packs = files.filter((f) => ZIP_DOC.test(f.name));
    if (packs.length > 0 && props.onPackNew !== undefined) {
      props.onPackNew(packs);
      return;
    }
    if (packs.length > 0 && props.onIngestRefs !== undefined) {
      props.onIngestRefs(packs);
      return;
    }
    const texts = files.filter((f) => !ZIP_DOC.test(f.name) && TEXT_DOC.test(f.name));
    const others = files.filter((f) => !TEXT_DOC.test(f.name));
    const read: V8Doc[] = [];
    const skipped: string[] = [];
    for (const f of texts.slice(0, 6)) {
      if (f.size > MAX_DOC_BYTES) {
        skipped.push(`${f.name}（超过 2MB）`);
        continue;
      }
      const text = await f.text();
      if (text.trim() !== "") read.push({ name: f.name, text });
    }
    if (read.length > 0) {
      setDocs((prev) => [...prev.filter((d) => !read.some((r) => r.name === d.name)), ...read].slice(0, 6));
      say(`已读入 ${read.length} 个文稿`);
    }
    if (skipped.length > 0) say(`这些文稿没读：${skipped.join("、")}`);
    if (others.length === 0) return;
    if (props.onIngestRefs !== undefined) props.onIngestRefs(others);
    else say(`只收 txt / md / srt，这些没读：${others.map((f) => f.name).join("、")}`);
  };

  const useReference = (ref: string) => {
    const recipe = pendingRecipe;
    setSheet(null);
    setPendingRecipe(null);
    if (recipe === null) return;
    writePrompt(recipe.build({ ...spec, ...recipe.patch }, ref));
    say(`参考已带上：${ref}`);
  };

  const pickTopic = (item: V8PickItem) => {
    writePrompt(
      `写一部${item.cat}短剧：${item.logline} ${spec.episodes} 集，每集 ${spec.episodeSec} 秒，${spec.style}。`,
    );
    say(`已套用选题「${item.title}」`);
  };

  /* 拖放区同时吃 Cmd+V：从文档里选中的正文、从资源管理器复制的 .md、从截图工具
     复制的图，粘进来都当成一次上传，不用先存成文件再选一遍。 */
  usePasteIn({
    active: true,
    onFiles: (files) => {
      if (files.some((f) => TEXT_DOC.test(f.name))) setMode("upload");
      void ingest(files);
    },
    onText: (text) => {
      setMode("upload");
      const name = `粘贴的剧本 ${docs.length + 1}.md`;
      setDocs((prev) => [...prev, { name, text }].slice(0, 6));
      say("已读入粘贴的正文");
    },
  });

  const start = () => {
    if (mode === "canvas") {
      // 「短剧画布」不是第三种开工方式，而是已经开好的那张画布的入口。
      props.onOpenCanvas();
      return;
    }
    const body = promptRef.current?.textContent?.trim() ?? prompt.trim();
    if (body === "" && docs.length === 0) {
      say("先写一句想拍什么");
      promptRef.current?.focus();
      return;
    }
    const withDocs = docs.reduce((acc, d) => `${acc}\n\n【${d.name}】\n${d.text}`, body);
    props.onStart({
      prompt: withDocs,
      spec,
      skills,
      gen: props.gen,
    });
  };

  return (
    <div className="v8 v8-sh-page">
      <div className="v8-sh-hero">
        <h1>
          和短剧 Agent <span>聊聊创作想法</span>
        </h1>
      </div>

      <div className="v8-sh-card" data-mode={mode}>
        <div className="v8-sh-top">
          <div className="v8-sh-modes">
            {MODE_TEXT.map((m) => (
              <button
                key={m.key}
                type="button"
                className={mode === m.key ? "is-on" : undefined}
                onClick={() => setMode(m.key)}
              >
                {m.label}
              </button>
            ))}
          </div>
        </div>

        <div className="v8-sh-main">
          <div className="v8-sh-prompt">
            <div className={`v8-sh-view${mode === "create" ? " is-on" : ""}`}>
              <div className="v8-sh-text">
                <p
                  ref={promptRef}
                  contentEditable
                  suppressContentEditableWarning
                  data-ph={PROMPT_PH}
                  onInput={(e) => {
                    const el = e.currentTarget;
                    /* 删空后浏览器常留一个 <br>，:empty 就失效了，占位文案会盖在残壳上出不来。 */
                    if ((el.textContent ?? "").trim() === "" && el.innerHTML !== "") el.innerHTML = "";
                    setPrompt(el.textContent ?? "");
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      start();
                    }
                  }}
                >
                  {prompt}
                </p>
              </div>
            </div>

            <div className={`v8-sh-view${mode === "upload" ? " is-on" : ""}`}>
              <button
                type="button"
                className="v8-sh-drop"
                onClick={() => fileRef.current?.click()}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  void ingest(Array.from(e.dataTransfer.files));
                }}
              >
                <span className="v8-di">
                  <svg
                    width="15"
                    height="15"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M12 16V5M8 9l4-4 4 4" />
                    <path d="M4.5 15v2.5a2.5 2.5 0 0 0 2.5 2.5h10a2.5 2.5 0 0 0 2.5-2.5V15" />
                  </svg>
                </span>
                <b>拖入剧本 / 小说 / 项目包，或点击选择</b>
                <span>txt / md / srt 单个 ≤ 2MB，最多 6 个；zip 新建一部短剧</span>
              </button>
              <input
                ref={fileRef}
                type="file"
                accept=".txt,.md,.markdown,.srt,.json,.zip"
                multiple
                hidden
                onChange={(e) => {
                  void ingest(Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
              />
              <div className="v8-sh-files">
                {docs.map((d) => (
                  <button
                    key={d.name}
                    type="button"
                    className="v8-sh-file"
                    title="点一下就不再带上"
                    onClick={() => setDocs((prev) => prev.filter((x) => x.name !== d.name))}
                  >
                    <span className="v8-fi">{(d.name.split(".").pop() ?? "txt").slice(0, 3).toUpperCase()}</span>
                    <span className="v8-fn">{d.name}</span>
                    <span className="v8-fs">{(d.text.length / 1000).toFixed(1)} 千字</span>
                    <span className="v8-fx">×</span>
                  </button>
                ))}
              </div>
            </div>

            <div className={`v8-sh-view${mode === "redraw" ? " is-on" : ""}`}>
              <button type="button" className="v8-sh-drop" onClick={() => props.onPickRefs()}>
                <span className="v8-di">
                  <svg
                    width="15"
                    height="15"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
                    <circle cx="9" cy="10" r="1.6" />
                    <path d="M5.4 17.2 9.6 13l3 3L15 13.6l3.6 3.6" />
                  </svg>
                </span>
                <b>上传要转绘的成片或分镜图</b>
                <span>mp4 / mov / png，单条 ≤ 60s</span>
              </button>
              <div className="v8-sh-ex">
                <span>目标风格</span>
                <button type="button" onClick={() => setSheet("style")}>
                  哥特 3D
                </button>
                <button type="button" onClick={() => setSheet("style")}>
                  暗黑胶片
                </button>
                <button type="button" onClick={() => setSheet("style")}>
                  雨夜霓虹
                </button>
              </div>
            </div>

            <div className={`v8-sh-view${mode === "canvas" ? " is-on" : ""}`}>
              <div className="v8-sh-cvt">
                <button type="button" style={{ backgroundImage: `url(${V8_THUMBS.pot})` }} />
                <button type="button" style={{ backgroundImage: `url(${V8_THUMBS.rain})` }} />
                <button type="button" style={{ backgroundImage: `url(${V8_THUMBS.candle})` }} />
              </div>
              <div className="v8-sh-ex">
                <span>在画布里排分镜、连镜头、局部重绘</span>
                <button type="button" onClick={props.onOpenCanvas}>
                  打开画布
                </button>
              </div>
            </div>
          </div>
        </div>

        <V8GenBar
          gen={props.gen}
          onChange={props.onGen}
          refs={props.refs}
          onPickRefs={props.onPickRefs}
          onRemoveRef={props.onRemoveRef}
        />

        <div className="v8-sh-foot">
          <div className="v8-sh-brow">
            <span className="v8-sh-atts">
              {atts.map((a) => (
                <span key={a} className="v8-sh-att">
                  <span>{a}</span>
                  <button
                    type="button"
                    aria-label="移除"
                    onClick={() => setAtts((prev) => prev.filter((x) => x !== a))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </span>
            <span className="v8-sh-count">{prompt.length.toLocaleString("en-US")} / 9,000 字</span>
            <button type="button" className="v8-sh-go" title="发送" onClick={start}>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path d="M8 12.5v-9M4.2 7.2 8 3.5l3.8 3.7" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </div>

          {pop === "at" ? (
            <div className="v8-sh-pop is-open" style={{ left: "14px" }}>
              <div className="v8-ph">引用项目里已有的</div>
              {props.projects.slice(0, 4).map((p) => (
                <button key={p.id} type="button" onClick={() => addAtt(`短剧 · ${p.title}`)}>
                  @ 短剧 · {p.title}
                </button>
              ))}
              {docs.map((d) => (
                <button key={d.name} type="button" onClick={() => addAtt(`文档 · ${d.name}`)}>
                  @ 文档 · {d.name}
                </button>
              ))}
              {props.projects.length === 0 && docs.length === 0 ? (
                <button type="button" onClick={props.onNewProject}>
                  还没有可引用的，去新建一个
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {props.projects.length === 0 ? (
        <div className="v8-sh-empty">
          <b>还没有短剧项目</b>
        </div>
      ) : (
        <div className="v8-sh-proj">
          <div className="v8-sh-sec">
            <span>我的短剧</span>
            <div>
              <button type="button" className="v8-sh-addp" onClick={props.onNewProject}>
                ＋ 新建短剧
              </button>
            </div>
          </div>
          <div className="v8-sh-pgrid">
            {props.projects.slice(0, 8).map((p) => (
              <div
                key={p.id}
                className={`v8-sh-pcard${menu !== null && menu.id === p.id ? " is-menu" : ""}`}
                role="button"
                tabIndex={0}
                onClick={() => props.onOpenProject(p.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") props.onOpenProject(p.id);
                }}
              >
                <span
                  className="v8-pc-th"
                  style={p.thumb === "" || p.thumbKind === "video" ? undefined : { backgroundImage: `url(${p.thumb})` }}
                >
                  {p.thumb !== "" && p.thumbKind === "video" ? <VideoThumb className="v8-pc-th-v" src={p.thumb} /> : null}
                  <em>{p.eps}</em>
                  {p.pinned === true ? <u className="v8-pc-pin" title="已置顶" /> : null}
                </span>
                <span className="v8-pc-m">
                  {renaming !== null && renaming.id === p.id ? (
                    <input
                      className="v8-pc-rename"
                      autoFocus
                      value={renaming.name}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setRenaming({ id: p.id, name: e.target.value })}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitRename();
                        if (e.key === "Escape") setRenaming(null);
                      }}
                    />
                  ) : (
                    <b>{p.title}</b>
                  )}
                </span>
                <button
                  type="button"
                  className="v8-pc-more"
                  aria-label="重命名、置顶或删除"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (menu !== null && menu.id === p.id) {
                      setMenu(null);
                      return;
                    }
                    const r = e.currentTarget.getBoundingClientRect();
                    setMenu({ id: p.id, x: Math.min(r.left, window.innerWidth - 150), y: r.bottom + 6 });
                    setConfirmDel(null);
                  }}
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
                    <circle cx="3.2" cy="8" r="1.4" />
                    <circle cx="8" cy="8" r="1.4" />
                    <circle cx="12.8" cy="8" r="1.4" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {menu === null ? null : (
        <>
          <div
            className="v8-pc-mask"
            onPointerDown={() => {
              setMenu(null);
            }}
          />
          <div className="v8-pc-menu" style={{ left: menu.x, top: menu.y }}>
            {(() => {
              const p = props.projects.find((x) => x.id === menu.id);
              const pinned = p?.pinned === true;
              return (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setRenaming({ id: menu.id, name: p?.title ?? "" });
                      setMenu(null);
                    }}
                  >
                    重命名
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      props.onPinProject(menu.id, !pinned);
                      setMenu(null);
                    }}
                  >
                    {pinned ? "取消置顶" : "置顶"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      props.onPackUpdate?.(menu.id);
                      setMenu(null);
                    }}
                  >
                    更新剧本
                  </button>
                  <button
                    type="button"
                    className="is-danger"
                    onClick={() => {
                      setDelAsk(menu.id);
                      setMenu(null);
                    }}
                  >
                    删除
                  </button>
                </>
              );
            })()}
          </div>
        </>
      )}

      {delAsk === null ? null : (
        <V8ConfirmModal
          title="确认删除"
          body="这部剧的正文、分镜和草稿会一起删掉。"
          danger
          onCancel={() => setDelAsk(null)}
          onOk={() => {
            props.onRemoveProject(delAsk);
            setDelAsk(null);
          }}
        />
      )}

      <div className={`v8-sh-toast${toast === null ? "" : " is-on"}`}>
        <u />
        <span>{toast ?? ""}</span>
      </div>

      <V8StyleSheet sheet={sheet} spec={spec} onClose={() => setSheet(null)} onSpec={patchSpec} />
      <V8GenreSheet sheet={sheet} spec={spec} onClose={() => setSheet(null)} onSpec={patchSpec} />
      <V8CanvasSheet sheet={sheet} spec={spec} onClose={() => setSheet(null)} onSpec={patchSpec} />
      <V8EpsSheet sheet={sheet} spec={spec} onClose={() => setSheet(null)} onSpec={patchSpec} />
      <V8PickSheet
        sheet={sheet}
        spec={spec}
        onClose={() => setSheet(null)}
        onSpec={patchSpec}
        onPick={pickTopic}
      />
      <V8SkillsSheet
        sheet={sheet}
        spec={spec}
        onClose={() => setSheet(null)}
        onSpec={patchSpec}
        skills={skills}
        onSkills={(names) => setSkills(names)}
      />
      <V8RefSheet
        sheet={sheet}
        spec={spec}
        onClose={() => {
          setSheet(null);
          setPendingRecipe(null);
        }}
        onSpec={patchSpec}
        projects={props.projects}
        onPick={useReference}
      />
    </div>
  );
}
