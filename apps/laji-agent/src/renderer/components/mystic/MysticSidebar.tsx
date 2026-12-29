/**
 * mystic 皮肤「天机阁」· 侧栏（槽位2：sidebarFor）。
 *
 * 契约 = 内置 Sidebar 的 props（与 TtySidebar 同一份，App 传入，不碰 IPC）。
 * 卦摊三档可切换（纯本地娱乐，非精算）：
 *   罗盘 —— 八卦罗盘（外环慢旋 80s / 太极反向 60s）；
 *   卦桶 —— 摇卦：摇桶动画 1.1s → 随机六爻 + 卦名断语（上吉/中平/小凶）；
 *   八字 —— 输生辰日期 + 时辰 → 四柱干支（年/月/日/时，含五虎遁五鼠遁）+ 五行旺衰 + 运势一句。
 * 任务列表 → 卦桶（按 workspaceRoot 分组，当前工作区最上，可展开）。
 * 数据：workspace / runs / activeRunId / route / connection；动作全走回调出站。
 */

import { Fragment, useMemo, useState, type ComponentProps } from "react";
import type { RunListEntry } from "@laji/client-core/shared/run-list";
import type { Sidebar } from "../Sidebar";

type SidebarProps = ComponentProps<typeof Sidebar>;

/** 当前工作区默认露出的卦桶数。 */
const PREVIEW = 8;
/** 其他工作区默认露出的卦桶数（更克制，避免多工作区时列表洪泛）。 */
const PREVIEW_OTHER = 4;

const NAV: { route: SidebarProps["route"]; label: string }[] = [
  { route: "settings", label: "设 卦 室" },
  { route: "skills", label: "符 箓" },
  { route: "experts", label: "仙 班" },
  { route: "connectors", label: "通 灵" },
];

const GOLD = "var(--ms-gold)";
const FAINT = "var(--ms-faint)";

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

/* ═══════════ 卦摊一档：八卦罗盘（外环卦符+地支慢旋，内太极反向） ═══════════ */

function Fortuneteller() {
  return (
    <svg width="44" height="44" viewBox="0 0 48 48" fill="none" aria-hidden>
      <circle cx="24" cy="17" r="9" style={{ stroke: GOLD }} strokeWidth="1.1" />
      <path d="M15 15c1-6 17-6 18 0" style={{ stroke: GOLD }} strokeWidth="1.1" />
      <rect x="20" y="5" width="8" height="5" rx="1.5" style={{ stroke: GOLD }} strokeWidth="1.1" />
      <circle cx="20.5" cy="16.5" r="0.9" style={{ fill: GOLD }} />
      <circle cx="27.5" cy="16.5" r="0.9" style={{ fill: GOLD }} />
      <path d="M24 20v2.5" style={{ stroke: GOLD }} strokeWidth="1" />
      <path d="M18 26c1.5 9 10.5 9 12 0" style={{ stroke: GOLD }} strokeWidth="1.1" />
      <path d="M14 44c2-12 18-12 20 0" style={{ stroke: GOLD }} strokeWidth="1.1" />
      <path d="M24 34v-5M20 31.5h8M21.5 34h5M22.5 36.5h3" style={{ stroke: GOLD }} strokeWidth="0.8" />
    </svg>
  );
}

function Bagua() {
  const tri = (x: number, y: number, ch: string) => (
    <text key={ch + x + y} x={x} y={y} fontSize="13" textAnchor="middle" style={{ fill: GOLD }} fontFamily="serif">
      {ch}
    </text>
  );
  const branch = (x: number, y: number, ch: string) => (
    <text key={ch} x={x} y={y} fontSize="7" textAnchor="middle" style={{ fill: FAINT }}>
      {ch}
    </text>
  );
  return (
    <svg viewBox="0 0 128 128" aria-hidden>
      <g className="ms-spin">
        <circle cx="64" cy="64" r="60" fill="none" style={{ stroke: "var(--ms-line)" }} strokeWidth="1.2" />
        <circle cx="64" cy="64" r="46" fill="none" style={{ stroke: "var(--ms-line)" }} strokeWidth="1" />
        <g>
          {tri(64, 15, "☰")}{tri(99, 29, "☱")}{tri(113, 64, "☲")}{tri(99, 103, "☳")}
          {tri(64, 120, "☴")}{tri(29, 103, "☵")}{tri(15, 64, "☶")}{tri(29, 29, "☷")}
        </g>
        <g>
          {branch(64, 27, "子")}{branch(77, 30, "丑")}{branch(88, 40, "寅")}{branch(96, 52, "卯")}
          {branch(98, 66, "辰")}{branch(94, 80, "巳")}{branch(84, 92, "午")}{branch(71, 99, "未")}
          {branch(57, 99, "申")}{branch(44, 92, "酉")}{branch(34, 80, "戌")}{branch(31, 66, "亥")}
        </g>
      </g>
      <g className="ms-taiji">
        <circle cx="64" cy="64" r="17" fill="var(--ms-panel2)" style={{ stroke: GOLD }} strokeWidth="1" />
        <path d="M64 47a8.5 8.5 0 0 1 0 17a8.5 8.5 0 0 0 0 17a17 17 0 0 0 0-34z" style={{ fill: GOLD }} opacity="0.85" />
        <circle cx="64" cy="55.5" r="2.6" fill="var(--ms-panel2)" />
        <circle cx="64" cy="72.5" r="2.6" style={{ fill: GOLD }} />
      </g>
    </svg>
  );
}

/* ═══════════ 卦摊二档：摇卦桶（摇桶 → 六爻卦象 + 卦名断语） ═══════════ */

interface HexDraw {
  name: string;
  verdict: "上吉" | "中平" | "小凶";
  note: string;
  lines: number[];
  moving: number;
}

/** 精选卦名 + 断语（娱乐用 24 卦） */
const HEX_POOL: ReadonlyArray<{ name: string; verdict: HexDraw["verdict"]; note: string }> = [
  { name: "乾为天", verdict: "上吉", note: "天行健——放手去做，此事宜快不宜拖。" },
  { name: "坤为地", verdict: "中平", note: "厚德载物——稳字当头，跟随后半程。" },
  { name: "水火既济", verdict: "上吉", note: "功成之象——收官事吉，宜总结不宜开新。" },
  { name: "火水未济", verdict: "中平", note: "事未成——差一把火，再续一炷香。" },
  { name: "地天泰", verdict: "上吉", note: "天地交而万物通——问路得路。" },
  { name: "天地否", verdict: "小凶", note: "闭塞之象——退一步，别硬顶。" },
  { name: "雷天大壮", verdict: "中平", note: "力盛——冲得动，但别冲过头。" },
  { name: "泽火革", verdict: "中平", note: "变通之象——旧法已钝，可换刀。" },
  { name: "风雷益", verdict: "上吉", note: "损上益下——加注有利。" },
  { name: "山天大畜", verdict: "中平", note: "蓄势——存粮练兵，动在旬外。" },
  { name: "水雷屯", verdict: "小凶", note: "屯难——草创之艰，先立根基。" },
  { name: "火风鼎", verdict: "上吉", note: "鼎新——去旧染，器成则食新。" },
  { name: "天风姤", verdict: "中平", note: "不期而遇——留意半路杀出的变数。" },
  { name: "泽水困", verdict: "小凶", note: "困顿——少说多忍，等水位退。" },
  { name: "地火明夷", verdict: "小凶", note: "晦而转——藏锋养晦，不宜出头。" },
  { name: "风山渐", verdict: "中平", note: "鸿雁渐进——按台阶走，急不得。" },
  { name: "水天需", verdict: "中平", note: "待时——云上于天，酒食贞吉。" },
  { name: "天泽履", verdict: "中平", note: "履虎尾——小心能咬到肉。" },
  { name: "地泽临", verdict: "上吉", note: "君临——势已近，临门一脚。" },
  { name: "山地剥", verdict: "小凶", note: "剥落——旧物将朽，弃之勿惜。" },
  { name: "泽天夬", verdict: "中平", note: "决断——当断则断，拖则生变。" },
  { name: "天雷无妄", verdict: "中平", note: "守正无妄——不越界，自有分寸。" },
  { name: "水山蹇", verdict: "小凶", note: "行难——绕道走，别硬蹚。" },
  { name: "雷水解", verdict: "上吉", note: "解除——结已开，宜速了断。" },
];

/** 单爻：1 = 阳爻 ───，0 = 阴爻 ─ ─ */
function drawHex(): HexDraw {
  const pick = HEX_POOL[Math.floor(Math.random() * HEX_POOL.length)]!;
  const lines = Array.from({ length: 6 }, () => (Math.random() < 0.5 ? 1 : 0));
  return { ...pick, lines, moving: Math.floor(Math.random() * 6) };
}

/** 卦桶：SVG 桶 + 签，摇桶动画后出卦。 */
function Guatong() {
  const [shaking, setShaking] = useState(false);
  const [result, setResult] = useState<HexDraw | null>(null);

  const shake = () => {
    if (shaking) return;
    setShaking(true);
    setResult(null);
    window.setTimeout(() => {
      setShaking(false);
      setResult(drawHex());
    }, 1100);
  };

  const verdictColor =
    result?.verdict === "上吉" ? "var(--ms-ok)" : result?.verdict === "小凶" ? "var(--ms-red)" : "var(--ms-dim)";

  return (
    <div className="msb-guatong">
      <div className={`msb-tong${shaking ? " is-shaking" : ""}`} title="摇一桶">
        <svg viewBox="0 0 96 96" aria-hidden>
          <g className="msb-tong-sticks">
            <rect x="36" y="18" width="4" height="34" rx="2" style={{ fill: GOLD }} transform="rotate(-14 38 35)" />
            <rect x="46" y="14" width="4" height="38" rx="2" style={{ fill: GOLD }} transform="rotate(4 48 33)" />
            <rect x="55" y="20" width="4" height="32" rx="2" style={{ fill: GOLD }} transform="rotate(17 57 36)" />
          </g>
          <path d="M28 48h40l-5 36H33z" fill="var(--ms-panel2)" style={{ stroke: GOLD }} strokeWidth="1.4" />
          <ellipse cx="48" cy="48" rx="20" ry="5.5" fill="var(--ms-bg)" style={{ stroke: GOLD }} strokeWidth="1.4" />
          <path d="M43 84h10M40 90h16" style={{ stroke: "var(--ms-line)" }} strokeWidth="2" />
        </svg>
      </div>
      <button type="button" className="msb-cast" onClick={shake} disabled={shaking}>
        {shaking ? "摇 之 …" : "摇 一 桶"}
      </button>
      {result ? (
        <div className="msb-hexresult">
          <div className="msb-hexname">
            {result.name}
            <span style={{ color: verdictColor }}>　{result.verdict}</span>
            {result.verdict === "上吉" ? <span style={{ color: "var(--ms-gold)" }}> ◈</span> : null}
          </div>
          <div className="msb-hexlines" aria-hidden>
            {[5, 4, 3, 2, 1, 0].map((i) => (
              <div key={i} className={`msb-hexline${i === result.moving ? " is-moving" : ""}`}>
                {result.lines[i] === 1 ? (
                  <span className="seg solid" />
                ) : (
                  <>
                    <span className="seg half" />
                    <span className="gap" />
                    <span className="seg half" />
                  </>
                )}
              </div>
            ))}
          </div>
          <div className="msb-hexnote">{result.note}</div>
          <div className="msb-hexnote" style={{ color: "var(--ms-faint)" }}>
            动爻在第{result.moving + 1}爻 · 娱乐一卦，莫问大事
          </div>
        </div>
      ) : (
        <div className="msb-hexresult msb-hexresult--empty">心诚则灵 —— 摇出一卦看今日吉凶</div>
      )}
    </div>
  );
}

/* ═══════════ 卦摊三档：八字排盘（四柱干支 + 五行 + 运势一句） ═══════════ */

const STEMS = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛", "壬", "癸"];
const BRANCHES = ["子", "丑", "寅", "卯", "辰", "巳", "午", "未", "申", "酉", "戌", "亥"];
/** 天干五行 / 地支五行 */
const STEM_WX = ["木", "木", "火", "火", "土", "土", "金", "金", "水", "水"];
const BRANCH_WX = ["水", "土", "木", "木", "土", "火", "火", "土", "金", "金", "土", "水"];
const WX_COLOR: Record<string, string> = {
  金: "#cfd6e0", 木: "#7fae6a", 水: "#6a9ac0", 火: "#e05a3a", 土: "#c8a050",
};
const HOUR_NAMES = ["子 23-1", "丑 1-3", "寅 3-5", "卯 5-7", "辰 7-9", "巳 9-11", "午 11-13", "未 13-15", "申 15-17", "酉 17-19", "戌 19-21", "亥 21-23"];
const WX_ADVICE: Record<string, string> = {
  金: "金气主锋芒——宜决断收敛，不宜恋战。",
  木: "木气主生发——宜开新枝，忌守成。",
  水: "水气主流转——宜顺势而为，多问多通。",
  火: "火气主声势——宜亮相表态，忌内耗。",
  土: "土气主厚积——宜夯基础，静候时机。",
};

interface BaziPlate {
  pillars: { label: string; stem: number; branch: number }[];
  wx: Record<string, number>;
  fortune: string;
}

function computeBazi(dateStr: string, hour: number): BaziPlate | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1901 || y > 2099 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;

  // 年柱（立春近似：按公历年计）
  const yearStem = (((y - 4) % 10) + 10) % 10;
  const yearBranch = (((y - 4) % 12) + 12) % 12;
  // 月支：节气近似（立春≈2月4日，寅月起）
  const monthBranch = (((mo - 2 + 12) % 12) + 2) % 12;
  // 月干：五虎遁（甲己→丙寅起）
  const monthStem = ([2, 4, 6, 8, 0][yearStem % 5]! + ((monthBranch - 2 + 12) % 12)) % 10;
  // 日柱：以 1900-01-01 = 甲戌（旬idx 10）为锚
  const days = Math.round((Date.UTC(y, mo - 1, d) - Date.UTC(1900, 0, 1)) / 86400000);
  const dayIdx = (((10 + days) % 60) + 60) % 60;
  const dayStem = dayIdx % 10;
  const dayBranch = dayIdx % 12;
  // 时柱：五鼠遁（甲己→甲子起）；时辰未知则不排时柱
  const pillars = [
    { label: "年", stem: yearStem, branch: yearBranch },
    { label: "月", stem: monthStem, branch: monthBranch },
    { label: "日", stem: dayStem, branch: dayBranch },
  ];
  if (hour >= 0) {
    pillars.push({ label: "时", stem: ((dayStem % 5) * 2 + hour) % 10, branch: hour });
  }

  const wx: Record<string, number> = { 金: 0, 木: 0, 水: 0, 火: 0, 土: 0 };
  for (const p of pillars) {
    wx[STEM_WX[p.stem]!] = (wx[STEM_WX[p.stem]!] ?? 0) + 1;
    wx[BRANCH_WX[p.branch]!] = (wx[BRANCH_WX[p.branch]!] ?? 0) + 1;
  }
  const entries = Object.entries(wx).sort((a, b) => b[1] - a[1]);
  const top = entries[0]!;
  const bottom = entries[entries.length - 1]!;
  const balanced = top[1] - bottom[1] <= 1;
  const fortune = balanced
    ? "五行流转尚匀——平顺之年，稳中取进。"
    : `命里多${top[0]}而少${bottom[0]}——${WX_ADVICE[top[0]] ?? ""} 缺者可补：近${bottom[0]}而行。`;
  return { pillars, wx, fortune };
}

function Bazi() {
  const [date, setDate] = useState("1990-01-01");
  const [hour, setHour] = useState(-1);
  const [plate, setPlate] = useState<BaziPlate | null>(null);

  const cast = () => setPlate(computeBazi(date, hour));

  return (
    <div className="msb-bazi">
      <div className="msb-bazi-row">
        <input
          type="date"
          value={date}
          min="1901-01-01"
          max="2099-12-31"
          onChange={(e) => setDate(e.target.value)}
          aria-label="生辰日期"
        />
        <select value={hour} onChange={(e) => setHour(Number(e.target.value))} aria-label="时辰">
          <option value={-1}>时辰未知</option>
          {HOUR_NAMES.map((h, i) => (
            <option key={h} value={i}>
              {h}
            </option>
          ))}
        </select>
      </div>
      <button type="button" className="msb-cast" onClick={cast}>
        排 盘
      </button>
      {plate ? (
        <div className="msb-bazi-plate">
          <div className="msb-pillars">
            {plate.pillars.map((p) => (
              <div key={p.label} className="msb-pillar">
                <span className="msb-pillar-label">{p.label}</span>
                <span className="msb-pillar-gz">
                  <b style={{ color: WX_COLOR[STEM_WX[p.stem]!] }}>{STEMS[p.stem]}</b>
                  <b style={{ color: WX_COLOR[BRANCH_WX[p.branch]!] }}>{BRANCHES[p.branch]}</b>
                </span>
              </div>
            ))}
          </div>
          <div className="msb-wxbar">
            {Object.entries(plate.wx).map(([el, n]) => (
              <span key={el} className="msb-wx" style={{ color: WX_COLOR[el]! }}>
                {el}
                <i>{n}</i>
              </span>
            ))}
          </div>
          <div className="msb-hexnote">{plate.fortune}</div>
          <div className="msb-hexnote" style={{ color: "var(--ms-faint)" }}>
            娱乐排盘 · 节气取近似，非精算历法
          </div>
        </div>
      ) : (
        <div className="msb-hexresult msb-hexresult--empty">报上生辰 —— 排四柱，看五行旺衰</div>
      )}
    </div>
  );
}

/* ═══════════ 卦桶（run.status → 上/中/下签） ═══════════ */

function verdictOf(status: string): { stick: string; cls: string } {
  if (status === "executing" || status === "awaiting") return { stick: "起卦中", cls: "is-live" };
  if (status === "completed" || status === "succeeded") return { stick: "已应", cls: "is-up" };
  if (status === "failed") return { stick: "有凶", cls: "is-down" };
  if (status === "cancelled") return { stick: "收卦", cls: "is-mid" };
  return { stick: "未解", cls: "is-mid" };
}

const QIAN_TODAY = "「莫听穿林打叶声，何妨吟啸且徐行」";

interface RunGroup {
  path: string;
  list: RunListEntry[];
}

/* ═══════════ 侧栏本体 ═══════════ */

type StallTab = "luopan" | "guatong" | "bazi";

export function MysticSidebar(props: SidebarProps) {
  const currentPath = props.workspace?.current?.path ?? null;
  /** 每个工作区的展开状态（key=workspaceRoot）。缺省 = 折叠预览。 */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  /** 卦摊档位：罗盘 / 卦桶 / 八字。 */
  const [stall, setStall] = useState<StallTab>("luopan");
  /** 侧栏折叠成图标条（给中间工作区让位）。 */
  const [mini, setMini] = useState(false);

  /** 计划任务行（scheduleJobId）、草稿行（isDraft）与已归档会话不上卦桶架。 */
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

  /** 折叠预览：默认每组只露最近 n 条；当前激活的卦若被折叠，顶替最后一条保位。 */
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
        className="msb-more"
        onClick={() => setExpanded((s) => ({ ...s, [path]: !s[path] }))}
        title={expandedNow ? "收起" : "展开全部"}
      >
        {expandedNow ? `└─ 收起（共 ${total} 卦）` : `└─ 还有 ${total - shown} 卦 …`}
      </div>
    ) : null;

  const row = (run: RunListEntry) => {
    const active = props.activeRunId === run.runId || props.activeRunId === run.latestRunId;
    const v = verdictOf(run.status);
    return (
      <button
        key={run.runId}
        type="button"
        className={`msb-row${active ? " is-active" : ""}`}
        onClick={() => void props.onOpenRun(run)}
        title={run.title || run.prompt}
      >
        <span className="msb-stick">{v.stick}</span>
        <span className="msb-tx">{run.title || run.prompt}</span>
        <span className={`msb-st ${v.cls}`}>
          {v.cls === "is-live" ? "◉" : v.cls === "is-up" ? "✓" : v.cls === "is-down" ? "✕" : "·"}
        </span>
      </button>
    );
  };

  const grpRow = (path: string, count: number) => (
    <div className="msb-grp" onClick={() => props.onOpenWorkspace?.(path)} title={path}>
      <span className="msb-grp-mk">◆</span>
      <span className="msb-grp-t">{spaceName(path)}</span>
      <span className="msb-grp-n">{count} 卦</span>
    </div>
  );

  const isEmpty = here.length === 0 && groups.length === 0;

  return (
    <aside className={`msb${mini ? " is-mini" : ""}`}>
      <div className="msb-ft">
        <Fortuneteller />
        {!mini ? (
          <div>
            <div className="msb-nm">青牛半仙</div>
            <div className="msb-tt">铁口直断 · 不准不要钱</div>
          </div>
        ) : null}
        <button
          type="button"
          className="msb-fold"
          onClick={() => setMini(!mini)}
          title={mini ? "展开卦摊" : "收起卦摊（给工作区让位）"}
        >
          {mini ? "»" : "«"}
        </button>
      </div>

      {!mini ? (
        <>
          {/* 卦摊三档：罗盘 / 卦桶 / 八字（占位高度固定，切换不跳） */}
          <div className="msb-stall">
        <div className="msb-tabs" role="tablist">
          {(
            [
              ["luopan", "罗 盘"],
              ["guatong", "卦 桶"],
              ["bazi", "八 字"],
            ] as [StallTab, string][]
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={stall === id}
              className={`msb-tab${stall === id ? " is-on" : ""}`}
              onClick={() => setStall(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="msb-stall-body">
          {stall === "luopan" ? (
            <div className="msb-bagua">
              <Bagua />
            </div>
          ) : null}
          {stall === "guatong" ? <Guatong /> : null}
          {stall === "bazi" ? <Bazi /> : null}
        </div>
      </div>

      <div className="msb-qian">
        今日灵签 · <b>第廿七签</b>
        <br />
        {QIAN_TODAY}
      </div>

      <div className="msb-sec msb-sec-row">
        <span className="msb-sec-t">卦 桶</span>
        <span className="msb-sec-acts">
          <button type="button" className="msb-secbtn" title="新卦桶（起一卦新会话）" onClick={() => props.onStartNewTask()}>＋ 卦</button>
          <button type="button" className="msb-secbtn" title="新建 / 打开工作区（开新卦摊）" onClick={() => props.onPickWorkspace()}>＋ 摊</button>
        </span>
      </div>
      <div className="msb-rows">
        {isEmpty ? (
          <div className="msb-empty">还没有问卦 —— 点上方「＋ 卦」起第一卦</div>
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

      {/* 仙门：一行四格小按钮（不占卦桶的纵向空间） */}
      <div className="msb-navgrid">
        {NAV.map((n) => (
          <button
            key={n.route}
            type="button"
            className={`msb-navbtn${props.route === n.route ? " is-active" : ""}`}
            onClick={() => props.onNavigate(n.route)}
          >
            {n.label}
          </button>
        ))}
      </div>

      <div className="msb-foot">
        <button type="button" onClick={() => props.onStartNewTask()}>摇新卦</button>
        <button type="button" onClick={() => props.onSearch()}>翻旧签</button>
      </div>
        </>
      ) : null}
    </aside>
  );
}
