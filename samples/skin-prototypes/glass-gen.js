/* 从 abyss-whale 派生 glass 皮肤包：单包 8 套配色 + 变量化的结构层。
 * 运行：node .laji/scratch/20260611-glass-gen.js */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const SRC = path.join(ROOT, "samples/skin-packs/abyss-whale/skin.css");
const OUT_DIR = path.join(ROOT, "samples/skin-packs/glass");

const P = [
  { id: "abyss", name: "深海鲸屿", a: "#174e73", b: "#061729", glass: "rgb(9 28 46 / 0.46)", line: "rgb(87 215 255 / 0.22)", lineS: "rgb(87 215 255 / 0.46)", ink: "#e6f5ff", dim: "#93aec4", faint: "#6d8798", glow: "#57d7ff", glow2: "#79f0d8", send: "#03121a" },
  { id: "mint", name: "薄荷深海", a: "#0e4d3c", b: "#04140f", glass: "rgb(9 36 30 / 0.46)", line: "rgb(79 227 176 / 0.22)", lineS: "rgb(79 227 176 / 0.46)", ink: "#e4fff4", dim: "#8fc8b4", faint: "#6b9a89", glow: "#4fe3b0", glow2: "#a8f5c8", send: "#03150f" },
  { id: "coral", name: "珊瑚海沟", a: "#5a2a20", b: "#180c09", glass: "rgb(44 18 14 / 0.48)", line: "rgb(255 143 122 / 0.22)", lineS: "rgb(255 143 122 / 0.46)", ink: "#ffe9e2", dim: "#c9a09a", faint: "#9b7a74", glow: "#ff8f7a", glow2: "#ffb9a3", send: "#1d0a06" },
  { id: "lilac", name: "丁香深海", a: "#3b2f6b", b: "#0c0918", glass: "rgb(26 20 48 / 0.48)", line: "rgb(183 155 255 / 0.22)", lineS: "rgb(183 155 255 / 0.46)", ink: "#efe7ff", dim: "#b3a6cf", faint: "#877da3", glow: "#b79bff", glow2: "#d9c6ff", send: "#0f0a1e" },
  { id: "polar", name: "极夜冰原", a: "#1d3355", b: "#050a12", glass: "rgb(12 22 38 / 0.52)", line: "rgb(143 182 255 / 0.2)", lineS: "rgb(143 182 255 / 0.44)", ink: "#eaf1ff", dim: "#9aabc9", faint: "#6d7d99", glow: "#8fb6ff", glow2: "#cfe0ff", send: "#06101f" },
  { id: "seaglass", name: "海雾玻璃", light: true, a: "#d6f0f8", b: "#eefbfe", glass: "rgb(255 255 255 / 0.72)", line: "rgb(12 159 189 / 0.26)", lineS: "rgb(12 159 189 / 0.52)", ink: "#0b2532", dim: "#3c6478", faint: "#6f8d9d", glow: "#0c9fbd", glow2: "#23cdb0", send: "#02252d" },
  { id: "dawn", name: "晨曦雾白", light: true, a: "#ffe6cf", b: "#fff8f1", glass: "rgb(255 255 255 / 0.74)", line: "rgb(240 138 75 / 0.26)", lineS: "rgb(240 138 75 / 0.52)", ink: "#33200f", dim: "#7a5b41", faint: "#a2856b", glow: "#f08a4b", glow2: "#ffc27a", send: "#2a1403" },
  { id: "moss", name: "苔藓浅滩", light: true, a: "#dcecd2", b: "#f4faf0", glass: "rgb(255 255 255 / 0.7)", line: "rgb(75 138 58 / 0.26)", lineS: "rgb(75 138 58 / 0.52)", ink: "#15260f", dim: "#4a6440", faint: "#7b9070", glow: "#4b8a3a", glow2: "#8fc96a", send: "#f4faf0" },
];

const mix = (x, px, y) => `color-mix(in srgb, ${x} ${px}%, ${y})`;
const alpha = (x, px) => `color-mix(in srgb, ${x} ${px}%, transparent)`;

function paletteBlock(p) {
  const L = [];
  L.push(':root[data-workbench-skin="glass"][data-skin-accent="' + p.id + '"] {');
  L.push(`  color-scheme: ${p.light ? "light" : "dark"};`);
  L.push("");
  if (p.light) {
    L.push(`  --aw-shelf: ${mix(p.a, 72, "#ffffff")};`);
    L.push(`  --aw-deep: ${mix(p.a, 26, "#ffffff")};`);
  } else {
    L.push(`  --aw-shelf: ${mix(p.a, 62, p.b)};`);
    L.push(`  --aw-deep: ${mix(p.a, 26, p.b)};`);
  }
  L.push(`  --aw-abyss: ${p.b};`);
  L.push("");
  L.push(`  --aw-glow: ${p.glow};`);
  L.push(`  --aw-glow-soft: ${p.glow2};`);
  L.push(`  --aw-ink: ${p.ink};`);
  L.push(`  --aw-ink-dim: ${p.dim};`);
  L.push(`  --aw-ink-faint: ${p.faint};`);
  L.push("");
  L.push(`  --aw-glass: ${p.glass};`);
  L.push(`  --aw-glass-soft: ${alpha("var(--aw-glass)", 70)};`);
  L.push(`  --aw-glass-strong: ${mix("var(--aw-glass)", 60, "var(--aw-deep)")};`);
  L.push(`  --aw-glass-solid: ${mix("var(--aw-glass)", 22, "var(--aw-deep)")};`);
  L.push(`  --aw-line: ${p.line};`);
  L.push(`  --aw-line-strong: ${p.lineS};`);
  L.push(`  --aw-on-glow: ${p.send};`);
  L.push(`  --aw-ink-strong: ${p.light ? "var(--aw-ink)" : "#ffffff"};`);
  L.push("");
  if (p.light) {
    L.push("  /* 浅色：高光是白玻璃的边，阴影是青灰而不是黑 */");
    L.push("  --aw-hi-1: rgb(255 255 255 / 0.92);");
    L.push("  --aw-hi-2: rgb(255 255 255 / 0.55);");
    L.push(`  --aw-shade-1: ${alpha("var(--aw-ink)", 12)};`);
    L.push(`  --aw-shade-2: ${alpha("var(--aw-ink)", 22)};`);
    L.push(`  --aw-glass-fill: ${mix("var(--aw-glow)", 10, "#ffffff")};`);
    L.push(`  --aw-glass-fill-2: ${mix("var(--aw-glow)", 6, "#ffffff")};`);
    L.push(`  --aw-dot: ${alpha("var(--aw-glow)", 42)};`);
    L.push(`  --aw-beam-a: ${alpha("var(--aw-glow)", 10)};`);
    L.push(`  --aw-beam-b: ${alpha("var(--aw-glow)", 4)};`);
    L.push(`  --aw-beam-c: ${alpha("var(--aw-glow-soft)", 7)};`);
    L.push(`  --aw-halo: ${alpha("var(--aw-glow)", 18)};`);
    L.push(`  --aw-halo-2: ${alpha("var(--aw-glow)", 6)};`);
    L.push(`  --aw-under: ${alpha("var(--aw-glow-soft)", 12)};`);
    L.push(`  --laji-wallpaper-scrim: ${alpha("var(--aw-abyss)", 40)};`);
    L.push("");
    L.push("  /* 浅底上的彩色半透明撑不住正文，代码块 / 引用 / 计划卡改用「白 + 一点色」 */");
    L.push(`  --laji-textCodeBlock-background: ${mix("var(--aw-glow)", 8, "#ffffff")};`);
    L.push(`  --laji-textBlockQuote-background: ${mix("var(--aw-glow-soft)", 10, "#ffffff")};`);
    L.push(`  --laji-button-secondaryForeground: ${mix("var(--aw-glow)", 82, "#0b2532")};`);
    L.push(`  --nv-plan-accent: ${mix("var(--aw-glow)", 78, "#4a2c06")};`);
    L.push("  --nv-plan-accent-strong: var(--aw-glow);");
    L.push(`  --nv-plan-soft: ${alpha("var(--aw-glow)", 12)};`);
    L.push(`  --nv-plan-soft-2: ${alpha("var(--aw-glow)", 20)};`);
    L.push(`  --nv-plan-border: ${alpha("var(--aw-glow)", 42)};`);
    L.push(`  --nv-plan-border-mix: ${alpha("var(--aw-glow)", 30)};`);
    L.push(`  --nv-plan-surface: ${mix("var(--aw-glow)", 6, "#ffffff")};`);
    L.push("  /* 语义色也跟着加深：亮绿 / 亮红画在白底上都是灯泡 */");
    L.push(`  --aw-ok: ${mix("var(--aw-glow-soft)", 70, "#0b2532")};`);
    L.push("  --aw-bad: #c0392b;");
    L.push("  --aw-amber: #a86a12;");
  } else {
    L.push("  --aw-hi-1: rgb(255 255 255 / 0.1);");
    L.push("  --aw-hi-2: rgb(255 255 255 / 0.05);");
    L.push("  --aw-shade-1: rgb(0 0 0 / 0.34);");
    L.push("  --aw-shade-2: rgb(0 0 0 / 0.6);");
    L.push(`  --aw-glass-fill: ${alpha("var(--aw-abyss)", 62)};`);
    L.push(`  --aw-glass-fill-2: ${alpha("var(--aw-abyss)", 44)};`);
    L.push(`  --aw-dot: ${alpha("var(--aw-glow)", 34)};`);
    L.push(`  --aw-beam-a: ${alpha("var(--aw-glow)", 7)};`);
    L.push(`  --aw-beam-b: ${alpha("var(--aw-glow)", 3)};`);
    L.push(`  --aw-beam-c: ${alpha("var(--aw-glow-soft)", 5)};`);
    L.push(`  --aw-halo: ${alpha("var(--aw-glow)", 32)};`);
    L.push(`  --aw-halo-2: ${alpha("var(--aw-glow)", 12)};`);
    L.push(`  --aw-under: ${alpha("var(--aw-glow-soft)", 16)};`);
    L.push(`  --laji-wallpaper-scrim: ${alpha("var(--aw-abyss)", 55)};`);
  }
  L.push("");
  L.push("  /* 天幕：顶亮 → 底深（浅色则是顶着色 → 底更白） */");
  L.push(`  --aw-sky-1: ${p.a};`);
  L.push(`  --aw-sky-2: ${mix(p.a, 70, p.b)};`);
  L.push(`  --aw-sky-3: ${mix(p.a, 42, p.b)};`);
  L.push(`  --aw-sky-4: ${mix(p.a, 18, p.b)};`);
  L.push(`  --aw-sky-5: ${p.b};`);
  L.push("}");
  return L.join("\n");
}

let css = fs.readFileSync(SRC, "utf8");
const before = css.length;

css = css.split('data-workbench-skin="abyss-whale"').join('data-workbench-skin="glass"');

// 1. 配色变体块：四段 → 八段
const vStart = css.indexOf("/* ── 配色变体 ──");
const vEnd = css.indexOf("/* ── 2. 海底背景 ──");
if (vStart < 0 || vEnd < 0 || vEnd < vStart) throw new Error("variant block not found");
const head = [
  "/* ── 配色变体 ──",
  " * 每套给全套变量：底色、玻璃、描边、正文、光，以及结构层（高光 / 阴影 / 天幕）。",
  " * 描边不再从 --aw-glow 派生 —— 浅色底上 22% 透明的亮青是看不见的。 */",
  "",
].join("\n");
css = css.slice(0, vStart) + head + P.map(paletteBlock).join("\n\n") + "\n\n" + css.slice(vEnd);

// 2. base 块补结构层兜底变量（默认深海，被上面各配色覆盖）
const railAnchor = "  /* 左侧图标 rail 宽度：侧栏总宽 = 这个 + 内置列表宽 */";
if (!css.includes(railAnchor)) throw new Error("rail anchor not found");
css = css.replace(
  railAnchor,
  [
    "  /* 结构层：高光 / 阴影 / 玻璃填充 / 天幕 —— 八套配色各自覆盖 */",
    "  --aw-hi-1: rgb(255 255 255 / 0.1);",
    "  --aw-hi-2: rgb(255 255 255 / 0.05);",
    "  --aw-shade-1: rgb(0 0 0 / 0.34);",
    "  --aw-shade-2: rgb(0 0 0 / 0.6);",
    "  --aw-glass-fill: rgb(9 28 46 / 0.3);",
    "  --aw-glass-fill-2: rgb(9 28 46 / 0.2);",
    "  --aw-on-glow: #03121a;",
    "  --aw-ink-strong: #ffffff;",
    "  --aw-dot: rgb(190 245 255 / 0.34);",
    "  --aw-beam-a: rgb(150 240 255 / 0.07);",
    "  --aw-beam-b: rgb(150 240 255 / 0.03);",
    "  --aw-beam-c: rgb(120 232 210 / 0.05);",
    "  --aw-halo: rgb(96 214 255 / 0.32);",
    "  --aw-halo-2: rgb(96 214 255 / 0.12);",
    "  --aw-under: rgb(110 232 200 / 0.16);",
    "  --aw-sky-1: #174e73;",
    "  --aw-sky-2: #12395a;",
    "  --aw-sky-3: #0a2439;",
    "  --aw-sky-4: #061729;",
    "  --aw-sky-5: #040b16;",
    "",
    railAnchor,
  ].join("\n"),
);

// 3. 组件里的字面量 → 变量（浅色下同一份样式也要成立）
const MAP = [
  ["rgb(255 255 255 / 0.1)", "var(--aw-hi-1)"],
  ["rgb(255 255 255 / 0.08)", "var(--aw-hi-1)"],
  ["rgb(255 255 255 / 0.07)", "var(--aw-hi-2)"],
  ["rgb(255 255 255 / 0.06)", "var(--aw-hi-2)"],
  ["rgb(255 255 255 / 0.05)", "var(--aw-hi-2)"],
  ["rgb(255 255 255 / 0.04)", "var(--aw-hi-2)"],
  ["rgb(255 255 255 / 0.035)", "var(--aw-hi-2)"],
  ["rgb(255 255 255 / 0.015)", "var(--aw-hi-2)"],
  ["rgb(0 0 0 / 0.7)", "var(--aw-shade-2)"],
  ["rgb(0 0 0 / 0.6)", "var(--aw-shade-2)"],
  ["rgb(0 0 0 / 0.55)", "var(--aw-shade-2)"],
  ["rgb(0 0 0 / 0.4)", "var(--aw-shade-1)"],
  ["rgb(0 0 0 / 0.38)", "var(--aw-shade-1)"],
  ["rgb(0 0 0 / 0.34)", "var(--aw-shade-1)"],
  ["rgb(0 0 0 / 0.3)", "var(--aw-shade-1)"],
  ["rgb(0 0 0 / 0.28)", "var(--aw-shade-1)"],
  ["rgb(0 0 0 / 0.26)", "var(--aw-shade-1)"],
  ["rgb(0 0 0 / 0.22)", "var(--aw-shade-1)"],
  ["rgb(9 28 46 / 0.3)", "var(--aw-glass-fill)"],
  ["rgb(9 28 46 / 0.2)", "var(--aw-glass-fill-2)"],
  ["rgb(10 32 50 / 0.34)", "var(--aw-glass-fill)"],
  ["rgb(8 24 38 / 0.26)", "var(--aw-glass-fill-2)"],
  ["var(--aw-glass-solid, #071522)", "var(--aw-glass-solid)"],
  ["color-mix(in srgb, #071522 82%, transparent)", "var(--aw-glass-solid)"],
  ["#0a1e30", "var(--aw-glass-solid)"],
  ["#04141f", "var(--aw-on-glow)"],
  ["#03121a", "var(--aw-on-glow)"],
  ["rgb(190 245 255 / 0.34)", "var(--aw-dot)"],
  ["rgb(150 240 255 / 0.07)", "var(--aw-beam-a)"],
  ["rgb(150 240 255 / 0.03)", "var(--aw-beam-b)"],
  ["rgb(120 232 210 / 0.05)", "var(--aw-beam-c)"],
  ["rgb(96 214 255 / 0.32)", "var(--aw-halo)"],
  ["rgb(96 214 255 / 0.12)", "var(--aw-halo-2)"],
  ["rgb(110 232 200 / 0.16)", "var(--aw-under)"],
  [
    "linear-gradient(180deg, #174e73 0%, #12395a 18%, #0a2439 52%, #061729 76%, #040b16 100%)",
    "linear-gradient(180deg, var(--aw-sky-1) 0%, var(--aw-sky-2) 18%, var(--aw-sky-3) 52%, var(--aw-sky-4) 76%, var(--aw-sky-5) 100%)",
  ],
];
// base 块与配色块里的变量定义必须保留原字面量：替换只从 body 背景往后的组件样式开始
const baseEnd = css.indexOf("/* ── 2. 海底背景 ──");
if (baseEnd < 0) throw new Error("body section not found");
let tail = css.slice(baseEnd);
for (const [from, to] of MAP) tail = tail.split(from).join(to);
css = css.slice(0, baseEnd) + tail;

// 4. 全局底子 / 光度残页：侧栏那层「上下两段渐变」、焦散光斑、阴影
//    是深海专用的硬编码值，浅色下会把侧栏刷回深板，必须走变量。
const GLOBAL = [
  ["--nd-shadow: 0 12px 40px rgb(0 0 0 / 0.55);", "--nd-shadow: 0 12px 40px var(--aw-shade-2);"],
  ["linear-gradient(180deg, rgb(12 36 56 / 0.5), rgb(6 18 30 / 0.64))", "linear-gradient(180deg, var(--aw-glass), var(--aw-glass-strong))"],
  ["rgb(160 240 255 / 0.055)", "color-mix(in srgb, var(--aw-halo) 17%, transparent)"],
  ["rgb(120 232 210 / 0.045)", "color-mix(in srgb, var(--aw-under) 28%, transparent)"],
  ["rgb(120 220 255 / 0.13)", "color-mix(in srgb, var(--aw-halo) 40%, transparent)"],
  ["color: #fff;", "color: var(--aw-ink-strong);"],
];
for (const [from, to] of GLOBAL) css = css.split(from).join(to);

const leftover = css.slice(baseEnd).match(/rgb\((?:0 0 0|255 255 255|9 28 46|8 24 38|10 32 50) \/ [\d.]+\)/g) || [];fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, "skin.css"), css, "utf8");

// skin.json
const accentColors = Object.fromEntries(P.map((p) => [p.id, { bg: p.b, fg: p.ink, accent: p.glow }]));
const themeByAccent = Object.fromEntries(P.filter((p) => p.light).map((p) => [p.id, "light"]));
const chromeByAccent = Object.fromEntries(
  P.map((p) => [p.id, p.light ? { color: "#ffffff", symbolColor: "#2b3d46" } : { color: p.b, symbolColor: p.ink }]),
);
const json = {
  id: "glass",
  name: "玻璃态",
  version: 1,
  description: "玻璃态皮肤：八套配色（深海 / 薄荷 / 珊瑚 / 丁香 / 极夜 / 海雾 / 晨曦 / 苔藓），深浅混排，原生窗控条跟着配色换。",
  theme: "dark",
  accents: P.map((p) => p.id),
  defaultAccent: "abyss",
  accentColors,
  themeByAccent,
  chrome: chromeByAccent.abyss,
  chromeByAccent,
  preview: "preview.svg",
  sidebarCollapse: true,
};
fs.writeFileSync(path.join(OUT_DIR, "skin.json"), JSON.stringify(json, null, 2) + "\n", "utf8");
fs.copyFileSync(path.join(ROOT, "samples/skin-packs/abyss-whale/preview.svg"), path.join(OUT_DIR, "preview.svg"));

console.log("css bytes:", before, "->", css.length);
console.log("leftover structural literals:", leftover.length, leftover.slice(0, 5));
console.log("palette blocks:", (css.match(/data-skin-accent="/g) || []).length);

