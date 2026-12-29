/**
 * food 皮肤「知味馆」· 侧栏（槽位2：sidebarFor）。
 *
 * 契约 = 内置 Sidebar 的 props（与 TtySidebar/MysticSidebar 同一份，
 * App 传入，不碰 IPC）。
 * 灶摊三件套：灶王爷（厨师帽线描 SVG）+ 蒸笼（笼屉慢旋 40s）+ 今日盲盒；
 * 任务列表 → 菜单签（烹制中/已出锅/糊了/打烊 按 run.status 映射）。
 * 分组对齐 TtySidebar/MysticSidebar：按 workspaceRoot 一组（◆ 名称 · n 道），
 * 当前工作区在最上，其余按最近活跃排序；每组默认只露最近几条，`└─ +N 展开全部` / 收起。
 * 盲盒：18 道家常加权随机（家常 70 / 解馋 25 / 犒劳 5），历史落 localStorage
 * （key: laji.food.blindbox，写失败静默降级为会话内记忆）。
 * 数据：workspace / runs / activeRunId / route / connection；动作全走回调出站。
 */

import { Fragment, useMemo, useState, type ComponentProps } from "react";
import type { RunListEntry } from "@laji/client-core/shared/run-list";
import type { Sidebar } from "../Sidebar";

type SidebarProps = ComponentProps<typeof Sidebar>;

/** 当前工作区默认露出的菜单签数。 */
const PREVIEW = 6;
/** 其他工作区默认露出的菜单签数（更克制，避免多工作区时列表洪泛）。 */
const PREVIEW_OTHER = 3;

const NAV: { route: SidebarProps["route"]; label: string }[] = [
  { route: "settings", label: "后 厨" },
  { route: "skills", label: "菜 谱" },
  { route: "experts", label: "名 厨" },
  { route: "connectors", label: "配 送" },
];

const FLAME = "var(--fd-flame)";
const FAINT = "var(--fd-faint)";

/* ── 盲盒菜库：[emoji, 菜名, 菜系, 稀有度] ── */
const MEALS: [string, string, string, "家常" | "解馋" | "犒劳"][] = [
  ["🍚", "番茄炒蛋盖饭", "盖浇", "家常"],
  ["🥘", "麻婆豆腐", "川菜", "家常"],
  ["🍳", "蛋炒饭", "主食", "家常"],
  ["🍜", "西红柿鸡蛋面", "面食", "家常"],
  ["🥔", "酸辣土豆丝盖饭", "盖浇", "家常"],
  ["🍲", "青椒肉丝盖饭", "盖浇", "家常"],
  ["🥟", "饺子", "面点", "解馋"],
  ["🍔", "汉堡炸鸡套餐", "快餐", "解馋"],
  ["🌶️", "麻辣香锅", "川菜", "解馋"],
  ["🍢", "麻辣烫", "小吃", "解馋"],
  ["🍜", "兰州拉面", "面食", "解馋"],
  ["🥞", "煎饼果子", "小吃", "解馋"],
  ["🍣", "寿司拼盘", "日料", "解馋"],
  ["🍗", "黄焖鸡米饭", "快餐", "解馋"],
  ["🍚", "螺蛳粉", "粉面", "解馋"],
  ["🍲", "火锅", "大餐", "犒劳"],
  ["🥩", "烤肉", "大餐", "犒劳"],
  ["🦞", "小龙虾", "大餐", "犒劳"],
];
const WEIGHT: Record<string, number> = { 家常: 70, 解馋: 25, 犒劳: 5 };
const LINES = ["灶王爷掐指一算：今天这碗，命里注定。", "灶火正旺，就它了，别纠结。", "再犹豫菜都凉了，开饭！", "这顿吃完，代码都有劲儿了。"];
const HIST_KEY = "laji.food.blindbox";
const HIST_MAX = 12;

interface MealPick {
  emoji: string;
  name: string;
  cat: string;
  rare: "家常" | "解馋" | "犒劳";
  line: string;
}

function pickMeal(): MealPick {
  const pool: (typeof MEALS)[number][] = [];
  MEALS.forEach((m) => pool.push(...Array(WEIGHT[m[3]]).fill(m)));
  const m = pool[Math.floor(Math.random() * pool.length)] ?? MEALS[0]!;
  return {
    emoji: m[0], name: m[1], cat: m[2], rare: m[3],
    line: LINES[Math.floor(Math.random() * LINES.length)] ?? LINES[0]!,
  };
}

/** 历史读写：localStorage 失败（隐私模式/满）静默退化为会话内。 */
function loadHist(): MealPick[] {
  try {
    const raw = localStorage.getItem(HIST_KEY);
    if (!raw) return [];
    const v = JSON.parse(raw);
    return Array.isArray(v) ? (v as MealPick[]) : [];
  } catch {
    return [];
  }
}
function saveHist(list: MealPick[]) {
  try {
    localStorage.setItem(HIST_KEY, JSON.stringify(list.slice(-HIST_MAX)));
  } catch {
    /* 会话内兜底，不打扰 */
  }
}

/** 工作区根路径等值（忽略尾分隔符与大小写，win32 友好）。 */
function sameRoot(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const norm = (p: string) => p.replace(/[\\/]+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

/** 工作区显示名：取路径末段。 */
function spaceName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** 灶王爷：厨师帽 + 圆脸 + 围裙（线描），头顶三缕热气 */
function StoveGod() {
  return (
    <svg width="44" height="52" viewBox="0 0 48 56" fill="none" aria-hidden className="fdb-steam">
      <g className="fdb-cloud">
        <path d="M17 9c-2-3 2-4 0-7M24 8c-2-3 2-4 0-7M31 9c-2-3 2-4 0-7" strokeWidth="1" strokeLinecap="round" style={{ stroke: FAINT }} />
      </g>
      <rect x="14" y="12" width="20" height="9" rx="4" strokeWidth="1.1" style={{ stroke: FAINT }} />
      <rect x="19" y="9" width="10" height="4" rx="2" strokeWidth="1.1" style={{ stroke: FAINT }} />
      <circle cx="24" cy="30" r="9" strokeWidth="1.1" style={{ stroke: FAINT }} />
      <circle cx="20.5" cy="29" r="0.9" style={{ fill: FAINT }} />
      <circle cx="27.5" cy="29" r="0.9" style={{ fill: FAINT }} />
      <path d="M21 33c2 1.6 4 1.6 6 0" strokeWidth="1" strokeLinecap="round" style={{ stroke: FAINT }} />
      <path d="M14 54c2-11 18-11 20 0" strokeWidth="1.1" style={{ stroke: FAINT }} />
      <path d="M24 42v-4M20.5 47h7" strokeWidth="0.9" style={{ stroke: FAINT }} />
    </svg>
  );
}

/** 蒸笼：笼屉沿 + 提耳（慢旋），屉上三点热气点缀 */
function Steamer() {
  return (
    <svg width="52" height="52" viewBox="0 0 52 52" fill="none" aria-hidden>
      <g className="fdb-spin">
        <circle cx="26" cy="26" r="22" fill="none" strokeWidth="1" strokeDasharray="4 5" style={{ stroke: FAINT }} />
        <circle cx="26" cy="4.5" r="1.6" style={{ fill: FLAME }} />
        <circle cx="45" cy="35" r="1.6" style={{ fill: FLAME }} />
        <circle cx="8" cy="36" r="1.6" style={{ fill: FLAME }} />
      </g>
      <ellipse cx="26" cy="26" rx="11" ry="5.5" fill="none" strokeWidth="1.1" style={{ stroke: FLAME }} />
      <path d="M15 26c3.6 3.6 18.4 3.6 22 0M17.5 23.5h17" fill="none" strokeWidth="0.9" style={{ stroke: FLAME }} />
    </svg>
  );
}

/** 盲盒餐盒（可点击摇盒） */
function BlindDrum({ shaking }: { shaking: boolean }) {
  return (
    <svg width="84" height="84" viewBox="0 0 92 92" fill="none" aria-hidden className={`fdb-drum${shaking ? " is-shaking" : ""}`}>
      <rect x="14" y="30" width="64" height="48" rx="8" strokeWidth="1.6" style={{ stroke: FLAME }} />
      <path d="M14 52h64" strokeWidth="1.2" style={{ stroke: FLAME }} />
      <rect x="20" y="22" width="52" height="10" rx="3" strokeWidth="1.4" style={{ stroke: FLAME }} />
      <path d="M46 22v-8" strokeWidth="1.4" style={{ stroke: FLAME }} />
      <circle cx="46" cy="11" r="3" strokeWidth="1.4" style={{ stroke: FLAME }} />
      <path d="M28 62c4 8 32 8 36 0" strokeWidth="1" style={{ stroke: FAINT }} />
      <text x="46" y="46" textAnchor="middle" fontSize="15" style={{ fill: FLAME }}>？</text>
    </svg>
  );
}

/** run.status → 菜单签 */
function verdictOf(status: string): { stick: string; cls: string } {
  if (status === "executing" || status === "awaiting") return { stick: "烹制中", cls: "is-live" };
  if (status === "completed" || status === "succeeded") return { stick: "已出锅", cls: "is-up" };
  if (status === "failed") return { stick: "糊了", cls: "is-down" };
  if (status === "cancelled") return { stick: "打烊", cls: "is-mid" };
  return { stick: "未出", cls: "is-mid" };
}

interface RunGroup {
  path: string;
  list: RunListEntry[];
}

export function FoodSidebar(props: SidebarProps) {
  const currentPath = props.workspace?.current?.path ?? null;
  /** 每个工作区的展开状态（key=workspaceRoot）。缺省 = 折叠预览。 */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  /** 盲盒状态：当前结果 / 摇盒中 / 历史。 */
  const [pick, setPick] = useState<MealPick | null>(null);
  const [shaking, setShaking] = useState(false);
  const [hist, setHist] = useState<MealPick[]>(() => loadHist());

  const roll = () => {
    if (shaking) return;
    setShaking(true);
    window.setTimeout(() => {
      const m = pickMeal();
      setShaking(false);
      setPick(m);
      setHist((prev) => {
        const next = [...prev, m].slice(-HIST_MAX);
        saveHist(next);
        return next;
      });
    }, 650);
  };

  /** 计划任务行（scheduleJobId）、草稿行（isDraft）与已归档会话不上菜单架。 */
  const archivedTaskIdsByPath = props.workspace?.archivedTaskIdsByPath;
  const visible = useMemo(
    () =>
      (props.runs ?? []).filter(
        (r) =>
          !r.scheduleJobId &&
          !r.isDraft &&
          !Object.entries(archivedTaskIdsByPath ?? {}).some(
            ([root, ids]) => sameRoot(root, r.workspaceRoot) && ids.includes(r.runId),
          ),
      ),
    [props.runs, archivedTaskIdsByPath],
  );

  /** 分组：当前工作区 first，其余按各自最近一条会话的活跃时间排序。 */
  const { here, groups } = useMemo(() => {
    const here: RunListEntry[] = [];
    const byRoot = new Map<string, RunListEntry[]>();
    for (const r of visible) {
      if (currentPath !== null && sameRoot(r.workspaceRoot, currentPath)) {
        here.push(r);
        continue;
      }
      const key = r.workspaceRoot || "(无空间)";
      const bucket = byRoot.get(key);
      if (bucket) bucket.push(r);
      else byRoot.set(key, [r]);
    }
    const byTime = (a: RunListEntry, b: RunListEntry) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0);
    here.sort(byTime);
    for (const list of byRoot.values()) list.sort(byTime);
    const groups: RunGroup[] = [...byRoot.entries()]
      .map(([path, list]) => ({ path, list }))
      .sort((a, b) => (b.list[0]?.createdAtMs ?? 0) - (a.list[0]?.createdAtMs ?? 0));
    return { here, groups };
  }, [visible, currentPath]);

  /** 折叠预览：默认每组只露最近 n 条；当前激活的灶若被折叠，顶替最后一条保位。 */
  const preview = (list: RunListEntry[], expandedNow: boolean, n: number): RunListEntry[] => {
    if (expandedNow || list.length <= n) return list;
    const cut = list.slice(0, n);
    if (props.activeRunId) {
      const idx = list.findIndex((r) => r.runId === props.activeRunId);
      const selected = list[idx];
      if (idx >= n && selected && n > 0) cut[n - 1] = selected;
    }
    return cut;
  };

  const moreRow = (total: number, shown: number, expandedNow: boolean, path: string) =>
    total > shown ? (
      <div
        className="fdb-more"
        onClick={() => setExpanded((s) => ({ ...s, [path]: !s[path] }))}
        title={expandedNow ? "收起" : "展开全部"}
      >
        {expandedNow ? `└─ 收起（共 ${total} 道）` : `└─ 还有 ${total - shown} 道 …`}
      </div>
    ) : null;

  const row = (run: RunListEntry) => {
    const active = props.activeRunId === run.runId || props.activeRunId === run.latestRunId;
    const v = verdictOf(run.status);
    return (
      <button
        key={run.runId}
        type="button"
        className={`fdb-row${active ? " is-active" : ""}`}
        onClick={() => void props.onOpenRun(run)}
        title={run.title || run.prompt}
      >
        <span className="fdb-stick">{v.stick}</span>
        <span className="fdb-tx">{run.title || run.prompt}</span>
        <span className={`fdb-st ${v.cls}`}>
          {v.cls === "is-live" ? "◉" : v.cls === "is-up" ? "✓" : v.cls === "is-down" ? "✕" : "·"}
        </span>
      </button>
    );
  };

  const grpRow = (path: string, count: number) => (
    <div
      className="fdb-grp"
      onClick={() => props.onOpenWorkspace?.(path)}
      title={path}
    >
      <span className="fdb-grp-mk">◆</span>
      <span className="fdb-grp-t">{spaceName(path)}</span>
      <span className="fdb-grp-n">{count} 道</span>
    </div>
  );

  const isEmpty = here.length === 0 && groups.length === 0;
  const conn = props.connection?.status ?? "disconnected";

  return (
    <aside className="fdb">
      <div className="fdb-ft">
        <StoveGod />
        <div>
          <div className="fdb-nm">灶王爷</div>
          <div className="fdb-tt">灶火正旺 · 宜开工</div>
        </div>
      </div>

      <div className="fdb-steamer">
        <Steamer />
      </div>

      {/* ── 今日盲盒 ── */}
      <div className="fdb-blindbox">
        <div className="fdb-bb-title">今 日 吃 什 么</div>
        <div className="fdb-bb-sub">摇一摇，灶王爷替你拿主意</div>
        <div className="fdb-bb-box">
          <BlindDrum shaking={shaking} />
        </div>
        {pick ? (
          <div className="fdb-bb-result">
            <span className="fdb-bb-emoji">{pick.emoji}</span>
            <span className={`fdb-bb-name is-${pick.rare}`}>{pick.name}</span>
            <span className="fdb-bb-rare">{pick.rare}</span>
          </div>
        ) : null}
        <button type="button" className="fdb-bb-go" onClick={roll} disabled={shaking}>
          {shaking ? "摇 盒 中…" : "开 饭"}
        </button>
        {pick ? (
          <div className="fdb-bb-acts">
            <button
              type="button"
              title="把菜名填进剪贴板并开一灶新任务"
              onClick={() => {
                try {
                  void navigator.clipboard?.writeText(`今天吃「${pick.name}」`);
                } catch {
                  /* 剪贴板不可用就算了 */
                }
                props.onStartNewTask();
              }}
            >
              就吃它
            </button>
            <button type="button" onClick={roll}>再来一盒</button>
          </div>
        ) : null}
        {hist.length > 0 ? (
          <div className="fdb-bb-hist" title="今日已开">
            {hist.slice(-5).map((m, i) => (
              <span key={`${m.name}-${i}`} className="fdb-bb-hchip">
                {m.emoji} <b className={m.rare !== "家常" ? `is-${m.rare}` : undefined}>{m.name}</b>
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <div className="fdb-sec">菜 单 签</div>
      <div className="fdb-rows">
        {isEmpty ? (
          <div className="fdb-empty">还没开灶 —— 点下方「起新灶」点第一道菜</div>
        ) : (
          <>
            {currentPath !== null ? grpRow(currentPath, here.length) : null}
            {preview(here, expanded[currentPath ?? ""] ?? false, PREVIEW).map(row)}
            {currentPath !== null ? moreRow(here.length, PREVIEW, expanded[currentPath] ?? false, currentPath) : null}
            {groups.map((g) => {
              const open = expanded[g.path] ?? false;
              return (
                <Fragment key={g.path}>
                  {grpRow(g.path, g.list.length)}
                  {preview(g.list, open, PREVIEW_OTHER).map(row)}
                  {moreRow(g.list.length, PREVIEW_OTHER, open, g.path)}
                </Fragment>
              );
            })}
          </>
        )}
      </div>

      <div className="fdb-sec">店 门</div>
      <div className="fdb-rows fdb-rows--nav">
        {NAV.map((n) => (
          <button
            key={n.route}
            type="button"
            className={`fdb-row${props.route === n.route ? " is-active" : ""}`}
            onClick={() => props.onNavigate(n.route)}
          >
            <span className="fdb-stick">·</span>
            <span className="fdb-tx">{n.label}</span>
          </button>
        ))}
      </div>

      <div className="fdb-foot">
        <button type="button" onClick={() => props.onStartNewTask()}>起新灶</button>
        <button type="button" onClick={() => props.onSearch()}>翻旧菜单</button>
      </div>
      <span title={conn} style={{ position: "absolute", left: 6, bottom: 4, fontSize: 9, color: conn === "connected" ? "var(--fd-ok)" : "var(--fd-red)" }}>
        ●
      </span>
    </aside>
  );
}
