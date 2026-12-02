// 资产页：工作区里真实存在的东西。左边一半是用户传进来的（`素材/`），
// 右边一半是工作台生成出来的（`产物/`），都按日期分组、按类型筛选。
//
// 这一页之前是四张写死的卡片，说的全是「假如有资产会是什么样」；现在改成读目录：
// 有一张图就显一张图，没有就说没有。缩略图走 laji-media:// 协议（见 main/studio-media-protocol.ts），
// 视频因此能直接抽首帧，不用把字节塞进 IPC。

import { useCallback, useEffect, useState } from "react";

import type { StudioAssetItem } from "../../shared/desktop-messages";
import { mediaKindOfRel, studioMediaUrl } from "../../shared/studio-media-path";
import { fetchStudioAssets, pickStudioUpload } from "../studio-bridge";
import type { StudioCanvasDoc } from "./store";
import { MediaLightbox } from "./StudioMedia";

type Tab = "assets" | "canvases" | "uploads";
type KindFilter = "all" | "image" | "video" | "audio";

const TABS: { key: Tab; label: string }[] = [
  { key: "assets", label: "我的资产" },
  { key: "canvases", label: "我的画布" },
  { key: "uploads", label: "我的上传" },
];

const KIND_TABS: { key: KindFilter; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "image", label: "图片" },
  { key: "video", label: "视频" },
  { key: "audio", label: "音频" },
];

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
          if (Number.isFinite(d) && d > 0) setDur(d);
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
        {kind === "video" ? <video src={studioMediaUrl(coverRel)} muted preload="metadata" playsInline /> : null}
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
          <button type="button" className="st-canvas-name" onClick={props.onOpen}>
            {props.doc.name}
          </button>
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
}) {
  const [tab, setTab] = useState<Tab>("assets");
  const [items, setItems] = useState<StudioAssetItem[] | null>(null);
  const [kind, setKind] = useState<KindFilter>("all");
  const [sort, setSort] = useState<"new" | "old">("new");
  const [zoom, setZoom] = useState<string | null>(null);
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
  const uploads = all.filter((it) => it.source === "upload").length;
  const onAssetsTab = tab !== "canvases";
  const shown = all
    .filter((it) => (tab === "uploads" ? it.source === "upload" : true))
    .filter((it) => kind === "all" || it.kind === kind)
    .sort((a, b) => (sort === "new" ? b.mtimeMs - a.mtimeMs : a.mtimeMs - b.mtimeMs));

  const canvases = [...props.canvases].sort((a, b) =>
    sort === "new" ? b.updatedAt - a.updatedAt : a.updatedAt - b.updatedAt,
  );

  // 已经按时间排过，这里只切成「日期 → 那天的条目」。
  const now = new Date();
  const groups: { label: string; items: StudioAssetItem[] }[] = [];
  for (const it of shown) {
    const label = dayLabel(it.mtimeMs, now);
    const last = groups[groups.length - 1];
    if (last !== undefined && last.label === label) last.items.push(it);
    else groups.push({ label, items: [it] });
  }

  const countOf = (key: Tab) => (key === "canvases" ? canvases.length : key === "uploads" ? uploads : all.length);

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
        {onAssetsTab ? (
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
          <div className="st-assets-tabs" />
        )}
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
      </div>

      {!onAssetsTab ? (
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
        ) : (
          <div className="st-assets-grid st-canvas-grid">
            {canvases.map((doc) => (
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
      ) : all.length === 0 ? (
        <div className="st-assets-hero">
          <div className="st-assets-art" aria-hidden="true">
            <i />
            <i />
            <i />
          </div>
          <p>释放你的创造力，从第一张图开始。</p>
          <button type="button" className="st-assets-cta" onClick={props.onCreate}>
            创造
          </button>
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

      {zoom !== null ? <MediaLightbox rel={zoom} onClose={() => setZoom(null)} /> : null}
    </div>
  );
}
