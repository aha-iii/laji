// 资产页：工作区里真实存在的东西。分两个互不重叠的页签——
// 「我的资产」只显工作台生成出来的（`产物/`），「我的上传」只显用户自己传进来的（`素材/`），
// 都按日期分组、按类型筛选。
//
// 这一页之前是四张写死的卡片，说的全是「假如有资产会是什么样」；现在改成读目录：
// 有一张图就显一张图，没有就说没有。缩略图走 laji-media:// 协议（见 main/studio-media-protocol.ts），
// 视频因此能直接抽首帧，不用把字节塞进 IPC。

import { useCallback, useEffect, useState } from "react";

import type { StudioAssetItem } from "../../shared/desktop-messages";
import { mediaKindOfRel, studioMediaUrl } from "../../shared/studio-media-path";
import { fetchStudioAssets, pickStudioUpload } from "../studio-bridge";
import type { StudioCanvasDoc } from "./store";
import { MediaLightbox, VideoThumb } from "./StudioMedia";

type Tab = "dramas" | "assets" | "canvases" | "uploads";
type KindFilter = "all" | "image" | "video" | "audio";

const TABS: { key: Tab; label: string }[] = [
  { key: "dramas", label: "我的短剧" },
  { key: "assets", label: "我的资产" },
  { key: "canvases", label: "我的画布" },
  { key: "uploads", label: "我的上传" },
];

/** 资产页的短剧卡：字段跟创作首页那张卡一致，不另存一份统计。 */
export interface AssetDramaCard {
  id: string;
  title: string;
  sub: string;
  thumb: string;
  thumbKind: "image" | "video";
  pct: number;
  eps: string;
  /** 每一集有哪些成片（按镜号排好）。点「按集播放」就照这个顺序连着放。 */
  episodes: readonly AssetEpisode[];
}

export interface AssetEpisode {
  id: string;
  name: string;
  /** 这一集已出片的镜头，顺序就是分镜顺序；空 = 还没出过片。 */
  rels: readonly string[];
}

type CanvasKindFilter = "all" | "drama" | "free";

const CANVAS_KINDS: { key: CanvasKindFilter; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "drama", label: "短剧画布" },
  { key: "free", label: "自由画布" },
];

const KIND_TABS: { key: KindFilter; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "image", label: "图片" },
  { key: "video", label: "视频" },
  { key: "audio", label: "音频" },
];

/** 鼠标悬停时能直接看的那一段：整剧封面就是成片就用它，否则拿第一集第一镜。 */
function dramaPreviewSrc(d: AssetDramaCard): string {
  if (d.thumbKind === "video") return d.thumb;
  for (const ep of d.episodes) {
    const rel = ep.rels[0];
    if (rel !== undefined) return studioMediaUrl(rel);
  }
  return "";
}

/** 短剧卡封面：静置是封帧，鼠标移上来就地循环放一段，不用点「播放」。 */
function DramaCover(props: { drama: AssetDramaCard; onOpen: () => void }) {
  const [hot, setHot] = useState(false);
  const preview = dramaPreviewSrc(props.drama);
  const live = hot && preview !== "";
  return (
    <button
      type="button"
      className={`st-canvas-cover${live ? " is-live" : ""}`}
      aria-label={`打开「${props.drama.title}」`}
      onClick={props.onOpen}
      onMouseEnter={() => setHot(true)}
      onMouseLeave={() => setHot(false)}
      onFocus={() => setHot(true)}
      onBlur={() => setHot(false)}
    >
      {props.drama.thumb === "" ? (
        <span className="st-canvas-blank" aria-hidden="true">
          <svg viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.5">
            <rect x="4" y="7" width="24" height="18" rx="2.5" />
            <path d="M4 12h24M9 7v5M16 7v5M23 7v5" />
            <path d="M13 17.5l6 3.5-6 3.5v-7Z" strokeLinejoin="round" />
          </svg>
        </span>
      ) : live ? (
        <video src={preview} muted loop autoPlay playsInline preload="auto" poster={props.drama.thumb} />
      ) : props.drama.thumbKind === "video" ? (
        <video src={props.drama.thumb} muted preload="metadata" playsInline />
      ) : (
        <img src={props.drama.thumb} alt={props.drama.title} loading="lazy" />
      )}
      <i className="st-drama-eps">{props.drama.eps}</i>
    </button>
  );
}

/** 一个月内按「今天 / 昨天 / 8月14日」，更早带上年份。日期就是分组标题。 */
function dayLabel(ms: number, now: Date): string {
  const d = new Date(ms);
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(d)) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function bytesText(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

function clockText(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 视频卡片的角标：读到元数据就显时长，读不到就老实写「视频」。 */
function VideoCard(props: { item: StudioAssetItem }) {
  const [dur, setDur] = useState<number | null>(null);
  const src = studioMediaUrl(props.item.rel);
  return (
    <>
      <video
        src={src}
        muted
        preload="metadata"
        playsInline
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) {
            setDur(d);
            /* 不 seek 就只有元数据、没有画面，卡片会是一块黑。 */
            if (e.currentTarget.currentTime === 0) e.currentTarget.currentTime = 0.04;
          }
        }}
      />
      <i className="st-asset-badge">
        {dur === null ? "视频" : `${Math.floor(dur / 60)}:${String(Math.round(dur % 60)).padStart(2, "0")}`}
      </i>
    </>
  );
}

/** 画布项目的封面：第一个出过图的节点拿来当缩略图，没有就摆一张淡点的占位。 */
function CanvasCard(props: {
  doc: StudioCanvasDoc;
  onOpen: () => void;
  onRemove: () => void;
  onRename: (name: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(props.doc.name);
  const cover = props.doc.nodes.find((n) => n.relPath !== undefined && n.relPath !== "");
  const coverRel = cover?.relPath ?? "";
  const kind = coverRel === "" ? null : mediaKindOfRel(coverRel);
  const d = new Date(props.doc.updatedAt);

  const commitName = () => {
    setEditing(false);
    const clean = name.trim();
    if (clean === "" || clean === props.doc.name) {
      setName(props.doc.name);
      return;
    }
    props.onRename(clean);
  };

  return (
    <figure className="st-canvas-card">
      <button
        type="button"
        className="st-canvas-cover"
        title={`${props.doc.name}\n${props.doc.nodes.length} 个节点 · ${d.getMonth() + 1}月${d.getDate()}日 ${clockText(props.doc.updatedAt)}`}
        onClick={props.onOpen}
      >
        {kind === "image" ? <img src={studioMediaUrl(coverRel)} alt="" loading="lazy" /> : null}
        {kind === "video" ? <VideoThumb src={studioMediaUrl(coverRel)} /> : null}
        {kind === null ? (
          <span className="st-canvas-blank">
            <svg viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.3">
              <rect x="6" y="5" width="8" height="22" rx="2" />
              <rect x="18" y="5" width="8" height="22" rx="2" />
            </svg>
          </span>
        ) : null}
      </button>
      <figcaption className="st-canvas-foot">
        {editing ? (
          <input
            className="st-canvas-rename"
            value={name}
            autoFocus
            onChange={(e) => setName(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitName();
              if (e.key === "Escape") {
                setName(props.doc.name);
                setEditing(false);
              }
            }}
          />
        ) : (
        <span className="st-canvas-name-wrap">
          {props.doc.mode === "drama" ? <i className="st-canvas-tag">短剧</i> : null}
          <button type="button" className="st-canvas-name" onClick={props.onOpen}>
            {props.doc.name}
          </button>
        </span>
        )}
        <button
          type="button"
          className="st-canvas-edit"
          title="重命名"
          onClick={() => {
            setName(props.doc.name);
            setEditing(true);
          }}
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
            <path d="M11 3.2l1.8 1.8-6.7 6.7-2.6.8.8-2.6L11 3.2Z" strokeLinejoin="round" />
            <path d="M9.6 4.6l1.8 1.8" />
          </svg>
        </button>
        <button type="button" className="st-canvas-del" title="删除画布" onClick={props.onRemove}>
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
            <path d="M4 5.4h8M6.6 5.4V4h2.8v1.4M5.2 5.4l.4 7.2h5l.4-7.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </figcaption>
    </figure>
  );
}

/**
 * 按集播放：一集内部连着放，镜头播完自动接下一镜。
 * 不做 ffmpeg 拼接——那是「导出成片」的事；这里只是看，点开就能看，不排队。
 *
 * 资产页和创作首页共用这一份：两边都是「看着播」，不该各写一个。
 */
export function EpisodePlayer(props: { drama: AssetDramaCard; onClose: () => void }) {
  /** 默认落在第一集里第一个有片的镜头，免得一打开就是空屏。 */
  const firstPlayable = Math.max(
    0,
    props.drama.episodes.findIndex((e) => e.rels.length > 0),
  );
  const [epAt, setEpAt] = useState(firstPlayable);
  const [relAt, setRelAt] = useState(0);
  const ep = props.drama.episodes[epAt];
  const rels = ep?.rels ?? [];
  const cur = rels[relAt] ?? "";

  const jumpEp = (i: number) => {
    setEpAt(i);
    setRelAt(0);
  };
  const next = () => setRelAt((i) => (i + 1 < rels.length ? i + 1 : i));

  return (
    <div className="st-player" role="dialog" aria-label={`${props.drama.title} 按集播放`}>
      <div className="st-player-veil" onClick={props.onClose} />
      <div className="st-player-sheet">
        <header className="st-player-head">
          <h3>{props.drama.title}</h3>
          <span>{ep?.name ?? "还没有集"}</span>
          <button type="button" className="st-player-x" onClick={props.onClose} aria-label="关闭">
            ×
          </button>
        </header>

        <div className="st-player-eps">
          {props.drama.episodes.map((e, i) => (
            <button
              key={e.id}
              type="button"
              className={i === epAt ? "st-player-ep is-on" : "st-player-ep"}
              onClick={() => jumpEp(i)}
            >
              {e.name}
              <i>{e.rels.length}</i>
            </button>
          ))}
        </div>

        <div className="st-player-stage">
          {cur === "" ? (
            <p className="st-player-empty">这一集还没有出片。去分镜页生成几镜，回来这里就能按集连着看。</p>
          ) : (
            <video
              key={cur}
              className="st-player-video"
              src={studioMediaUrl(cur)}
              controls
              autoPlay
              playsInline
              onEnded={next}
            />
          )}
        </div>

        <footer className="st-player-foot">
          <span>
            第 {rels.length === 0 ? 0 : relAt + 1} / {rels.length} 镜
          </span>
          <button
            type="button"
            className="st-drama-open"
            disabled={relAt === 0}
            onClick={() => setRelAt((i) => Math.max(0, i - 1))}
          >
            上一镜
          </button>
          <button
            type="button"
            className="st-drama-open"
            disabled={relAt + 1 >= rels.length}
            onClick={next}
          >
            下一镜
          </button>
        </footer>
      </div>
    </div>
  );
}

export function AssetsView(props: {
  /** 「拿来当参考」：把这一条塞进舞台的参考位并跳回创作页。 */
  onUseAsRef: (item: StudioAssetItem) => void;
  /** 空状态上的「创造」：回创作页。 */
  onCreate: () => void;
  /** 保存下来的画布项目。 */
  canvases: readonly StudioCanvasDoc[];
  /** 打开一份画布：进画布视图接着编辑。 */
  onOpenCanvas: (id: string) => void;
  /** 开一张新画布。 */
  onNewCanvas: () => void;
  onRemoveCanvas: (id: string) => void;
  onRenameCanvas: (id: string, name: string) => void;
  /** 「我的短剧」：一部一张卡，不把每部剧的镜头摊成一堆文件。 */
  dramas: readonly AssetDramaCard[];
  /** 点一张短剧卡：回到那一部接着拍。 */
  onOpenDrama: (id: string) => void;
  /** 删掉这一部短剧（镜头、正文一起走）。卡上二次点击确认。 */
  onRemoveDrama?: (id: string) => void;
}) {
  const [tab, setTab] = useState<Tab>("dramas");
  const [items, setItems] = useState<StudioAssetItem[] | null>(null);
  const [kind, setKind] = useState<KindFilter>("all");
  const [sort, setSort] = useState<"new" | "old">("new");
  const [cvKind, setCvKind] = useState<CanvasKindFilter>("all");
  const [zoom, setZoom] = useState<string | null>(null);
  /** 在播哪一部：存 id，弹层里自己管是第几集、第几镜。 */
  const [playing, setPlaying] = useState<string | null>(null);
  /** 短剧卡右键菜单：删除只在这里，先变成「确认删除」，再点一次才真删。 */
  const [cardMenu, setCardMenu] = useState<{ id: string; x: number; y: number; armed: boolean } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setItems(await fetchStudioAssets());
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const onUpload = async () => {
    setBusy(true);
    try {
      const res = await pickStudioUpload("all");
      if (res.items.length > 0) await load();
    } finally {
      setBusy(false);
    }
  };

  const all = items ?? [];
  // 「我的资产」只放工作台生成的东西，用户自己传的归「我的上传」，两边不重叠。
  const assets = all.filter((it) => it.source !== "upload");
  const uploads = all.filter((it) => it.source === "upload");
  const onAssetsTab = tab === "assets" || tab === "uploads";
  const shown = (tab === "uploads" ? uploads : assets)
    .filter((it) => kind === "all" || it.kind === kind)
    .sort((a, b) => (sort === "new" ? b.mtimeMs - a.mtimeMs : a.mtimeMs - b.mtimeMs));

  const canvases = [...props.canvases].sort((a, b) =>
    sort === "new" ? b.updatedAt - a.updatedAt : a.updatedAt - b.updatedAt,
  );
  // 短剧画布是按镜头自动播种的，和随手画的自由画布混在一列里会越用越乱。
  const shownCanvases = canvases.filter((d) => cvKind === "all" || (d.mode ?? "free") === cvKind);

  // 已经按时间排过，这里只切成「日期 → 那天的条目」。
  const now = new Date();
  const groups: { label: string; items: StudioAssetItem[] }[] = [];
  for (const it of shown) {
    const label = dayLabel(it.mtimeMs, now);
    const last = groups[groups.length - 1];
    if (last !== undefined && last.label === label) last.items.push(it);
    else groups.push({ label, items: [it] });
  }

  const countOf = (key: Tab) =>
    key === "canvases"
      ? canvases.length
      : key === "uploads"
        ? uploads.length
        : key === "dramas"
          ? props.dramas.length
          : assets.length;

  return (
    <div className="st-assets">
      <div className="st-assets-bar">
        <div className="st-assets-seg">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              className={`st-assets-seg-item ${tab === t.key ? "is-on" : ""}`}
              onClick={() => setTab(t.key)}
            >
              {t.label}
              <i>{countOf(t.key)}</i>
            </button>
          ))}
        </div>
        <div className="st-assets-ops">
          {onAssetsTab ? null : (
            <button type="button" className="st-assets-ghost" onClick={props.onNewCanvas}>
              新建画布
            </button>
          )}
          <button type="button" className="st-assets-upload" onClick={() => void onUpload()} disabled={busy}>
            {busy ? "上传中…" : "上传素材"}
          </button>
        </div>
      </div>

      <div className="st-assets-filters">
        {tab === "dramas" ? null : onAssetsTab ? (
          <div className="st-assets-tabs">
            {KIND_TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                className={`st-assets-tab ${kind === t.key ? "is-on" : ""}`}
                onClick={() => setKind(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>
        ) : (
          <div className="st-assets-tabs">
            {CANVAS_KINDS.map((k) => (
              <button
                key={k.key}
                type="button"
                className={`st-assets-tab ${cvKind === k.key ? "is-on" : ""}`}
                onClick={() => setCvKind(k.key)}
              >
                {k.label}
              </button>
            ))}
          </div>
        )}
        {tab === "dramas" ? null : (
          <button
            type="button"
            className="st-assets-sort"
            onClick={() => setSort((v) => (v === "new" ? "old" : "new"))}
            title="切换排序"
          >
            {sort === "new" ? "最新" : "最早"}
            <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M3 4.5l3 3 3-3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
      </div>

      {tab === "dramas" ? (
        props.dramas.length === 0 ? (
          <div className="st-assets-hero">
            <div className="st-assets-art" aria-hidden="true">
              <i />
              <i />
              <i />
            </div>
            <p>还没有短剧。开一部，镜头和成片都会归到它名下，不会散成一堆单张。</p>
            <button type="button" className="st-assets-cta" onClick={props.onCreate}>
              开一部短剧
            </button>
          </div>
        ) : (
          <div className="st-assets-grid st-canvas-grid">
            {props.dramas.map((d) => (
              <figure
                key={d.id}
                className="st-canvas-card st-drama-card"
                onContextMenu={(e) => {
                  e.preventDefault();
                  setCardMenu({ id: d.id, x: e.clientX, y: e.clientY, armed: false });
                }}
              >
                <DramaCover drama={d} onOpen={() => props.onOpenDrama(d.id)} />
                <figcaption className="st-canvas-foot">
                  <div className="st-drama-meta">
                    <b>{d.title}</b>
                    <span>{d.sub}</span>
                    <span className="st-drama-bar" aria-hidden="true">
                      <u style={{ width: `${Math.min(100, Math.max(2, d.pct))}%` }} />
                    </span>
                  </div>
                  <button
                    type="button"
                    className="st-drama-play"
                    title="按集播放"
                    onClick={() => setPlaying(d.id)}
                  >
                    <svg viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                      <path d="M3.4 2.2 9.4 6l-6 3.8V2.2Z" />
                    </svg>
                    播放
                  </button>
                  <button type="button" className="st-drama-open" onClick={() => props.onOpenDrama(d.id)}>
                    打开
                  </button>
                </figcaption>
              </figure>
            ))}
          </div>
        )
      ) : !onAssetsTab ? (
        canvases.length === 0 ? (
          <div className="st-assets-hero">
            <div className="st-assets-art" aria-hidden="true">
              <i />
              <i />
              <i />
            </div>
            <p>您的画布项目将保存在此处。点「新建画布」开始创作。</p>
            <button type="button" className="st-assets-cta" onClick={props.onNewCanvas}>
              开始创作
            </button>
          </div>
        ) : shownCanvases.length === 0 ? (
          <p className="st-assets-empty">这一类还没有画布，切回「全部」看看。</p>
        ) : (
          <div className="st-assets-grid st-canvas-grid">
            {shownCanvases.map((doc) => (
              <CanvasCard
                key={doc.id}
                doc={doc}
                onOpen={() => props.onOpenCanvas(doc.id)}
                onRemove={() => props.onRemoveCanvas(doc.id)}
                onRename={(name) => props.onRenameCanvas(doc.id, name)}
              />
            ))}
          </div>
        )
      ) : items === null ? (
        <p className="st-assets-empty">正在扫工作区…</p>
      ) : (tab === "uploads" ? uploads : assets).length === 0 ? (
        <div className="st-assets-hero">
          <div className="st-assets-art" aria-hidden="true">
            <i />
            <i />
            <i />
          </div>
          <p>
            {tab === "uploads"
              ? "还没有上传的素材。点「上传素材」把本地的图、视频放进来。"
              : "释放你的创造力，从第一张图开始。"}
          </p>
          {tab === "uploads" ? (
            <button type="button" className="st-assets-cta" onClick={() => void onUpload()} disabled={busy}>
              上传素材
            </button>
          ) : (
            <button type="button" className="st-assets-cta" onClick={props.onCreate}>
              创造
            </button>
          )}
        </div>
      ) : shown.length === 0 ? (
        <p className="st-assets-empty">这个筛选下没有东西，换个类型看看。</p>
      ) : (
        groups.map((g) => (
          <section key={g.label} className="st-assets-group">
            <h3>
              <span>{g.label}</span>
              <i>{g.items.length}</i>
            </h3>
            <div className="st-assets-grid">
              {g.items.map((it) => (
                <figure key={it.rel} className={`st-asset ${it.kind}`}>
                  <button
                    type="button"
                    className="st-asset-thumb"
                    title={`${it.name}\n${bytesText(it.bytes)} · ${clockText(it.mtimeMs)}`}
                    onClick={() => setZoom(it.rel)}
                  >
                    {it.kind === "image" ? <img src={studioMediaUrl(it.rel)} alt={it.name} loading="lazy" /> : null}
                    {it.kind === "video" ? <VideoCard item={it} /> : null}
                    {it.kind === "audio" ? <span className="st-asset-audio">音频</span> : null}
                  </button>
                  <figcaption>
                    <span className="st-asset-name">{it.name}</span>
                    <span className={`st-asset-src is-${it.source}`}>{it.source === "upload" ? "上传" : "生成"}</span>
                  </figcaption>
                  <div className="st-asset-acts">
                    <button
                      type="button"
                      onClick={() => props.onUseAsRef(it)}
                      title={mediaKindOfRel(it.rel) === "image" ? "放到舞台参考位" : "用它作为参考接着说"}
                    >
                      作参考
                    </button>
                    <button type="button" onClick={() => setZoom(it.rel)}>
                      放大
                    </button>
                  </div>
                </figure>
              ))}
            </div>
          </section>
        ))
      )}

      {cardMenu === null ? null : (
        <>
          <div
            className="st-ctx-veil"
            onPointerDown={() => setCardMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setCardMenu(null);
            }}
          />
          <div
            className="st-ctx-menu"
            role="menu"
            style={{
              left: cardMenu.x,
              top: cardMenu.y,
              /* 靠边时向左/向上翻，不把菜单顶到窗口外 */
              transform: `translate(${cardMenu.x > window.innerWidth - 190 ? "-100%" : "0"}, ${
                cardMenu.y > window.innerHeight - 150 ? "-100%" : "0"
              })`,
            }}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const id = cardMenu.id;
                setCardMenu(null);
                props.onOpenDrama(id);
              }}
            >
              打开
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const id = cardMenu.id;
                setCardMenu(null);
                setPlaying(id);
              }}
            >
              按集播放
            </button>
            {props.onRemoveDrama === undefined ? null : (
              <>
                <i className="st-ctx-sep" />
                <button
                  type="button"
                  role="menuitem"
                  className="is-danger"
                  onClick={() => {
                    if (!cardMenu.armed) {
                      setCardMenu({ ...cardMenu, armed: true });
                      return;
                    }
                    const id = cardMenu.id;
                    setCardMenu(null);
                    setPlaying((v) => (v === id ? null : v));
                    props.onRemoveDrama?.(id);
                  }}
                >
                  {cardMenu.armed ? "再点一次，确认删除" : "删除这部短剧"}
                </button>
              </>
            )}
          </div>
        </>
      )}

      {zoom !== null ? <MediaLightbox rel={zoom} onClose={() => setZoom(null)} /> : null}
      {playing === null ? null : (
        (() => {
          const d = props.dramas.find((x) => x.id === playing);
          return d === undefined ? null : <EpisodePlayer drama={d} onClose={() => setPlaying(null)} />;
        })()
      )}
    </div>
  );
}
