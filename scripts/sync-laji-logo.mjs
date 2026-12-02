#!/usr/bin/env node
// Propagate apps/laji-agent/assets/agent-corex-logo.svg to every Laji logo consumer.
//
// Usage:
//   node scripts/sync-laji-logo.mjs              # copy SVG + AppLogo.tsx
//   node scripts/sync-laji-logo.mjs --icons      # also npm run icon (desktop apps)
//   node scripts/sync-laji-logo.mjs --vscode     # also patch vendor/vscode + laji.svg PNGs

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const lajiRoot = resolve(here, "..");
const ssot = resolve(lajiRoot, "apps/laji-agent/assets/agent-corex-logo.svg");

/** waf monorepo root (…/waf). Undefined in %LOCALAPPDATA%/laji-dev mirrors. */
function resolveMonorepoRoot() {
  const fromEnv = process.env.LAJI_MONOREPO_ROOT?.trim();
  if (fromEnv && existsSync(fromEnv)) return resolve(fromEnv);
  const candidate = resolve(lajiRoot, "../..");
  // Require a known product tree — do not key off .nerve alone (may exist under AppData by mistake).
  if (existsSync(resolve(candidate, "Nerve-agent")) || existsSync(resolve(candidate, "Nerve-waf"))) {
    return candidate;
  }
  // Canonical checkout: …/waf/Nerve-agent/Laji
  if (
    existsSync(resolve(lajiRoot, "../../Nerve-agent")) &&
    /(?:[/\\]Laji)$/.test(lajiRoot.replace(/\\/g, "/"))
  ) {
    return resolve(lajiRoot, "../..");
  }
  return null;
}

const monorepoRoot = resolveMonorepoRoot();

if (!existsSync(ssot)) {
  console.error(`[sync-laji-logo] missing SSOT: ${ssot}`);
  process.exit(1);
}

const svg = readFileSync(ssot, "utf8").trim() + "\n";

/** Paths relative to Nerve-agent/Laji unless noted. */
const SVG_TARGETS = [
  "apps/laji-agent/src/renderer/public/favicon.svg",
  "apps/desktop/assets/agent-corex-logo.svg",
  "apps/desktop/src/renderer/public/favicon.svg",
  "apps/laji-editor/assets/agent-corex-logo.svg",
  "apps/laji-editor/src/renderer/public/favicon.svg",
  "apps/vscode-extension/media/laji.svg",
  "apps/vscode-extension/media/nerve.svg",
];

/** Monorepo-level copies (outside Laji tree). */
const MONOREPO_SVG_TARGETS = [
  ".nerve/assets/agent-corex-logo.svg",
  "assets/agent-corex/logo.svg",
];

/** Refresh dist favicons when a prior build left stale files behind. */
const DIST_FAVICONS = [
  "apps/laji-agent/dist/renderer/favicon.svg",
  "apps/desktop/dist/renderer/favicon.svg",
  "apps/laji-editor/dist/renderer/favicon.svg",
];

function writeSvg(relPath, base = lajiRoot) {
  const out = resolve(base, relPath);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, svg, "utf8");
  console.log(`[sync-laji-logo] wrote ${out}`);
}

/** SVG presentation attributes that React requires in camelCase. */
const JSX_ATTRS = {
  "stroke-width": "strokeWidth",
  "stroke-linecap": "strokeLinecap",
  "stroke-linejoin": "strokeLinejoin",
  "stroke-opacity": "strokeOpacity",
  "fill-opacity": "fillOpacity",
  "fill-rule": "fillRule",
  "clip-rule": "clipRule",
  "clip-path": "clipPath",
  "stop-color": "stopColor",
  "stop-opacity": "stopOpacity",
  "gradient-units": "gradientUnits",
  "gradient-transform": "gradientTransform",
};

function svgBodyToJsx(body) {
  return body
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) =>
      line.replace(/\s([a-z]+(?:-[a-z]+)+)=/g, (whole, name) => {
        const jsx = JSX_ATTRS[name];
        return jsx ? ` ${jsx}=` : whole;
      }),
    )
    .map((line) => `      ${line}`)
    .join("\n");
}

function writeAppLogo() {
  const match = svg.match(/<svg[\s\S]*?>([\s\S]*)<\/svg>/i);
  if (!match?.[1]) {
    console.error("[sync-laji-logo] could not parse SSOT SVG body");
    process.exit(1);
  }
  const tsx = `interface Props {
  size?: number;
  className?: string;
}

/** Laji mark — synced from apps/laji-agent/assets/agent-corex-logo.svg via scripts/sync-laji-logo.mjs */
export function AppLogo({ size = 16, className }: Props) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 512 512"
      width={size}
      height={size}
      className={className}
      aria-hidden
    >
${svgBodyToJsx(match[1])}
    </svg>
  );
}
`;
  const out = resolve(lajiRoot, "packages/laji-ui/src/components/AppLogo.tsx");
  writeFileSync(out, tsx, "utf8");
  console.log(`[sync-laji-logo] wrote ${out}`);
}

function iconsFresh(cwd) {
  const ico = resolve(cwd, "build/icon.ico");
  if (!existsSync(ico)) return false;
  try {
    // Compare against SSOT, not the per-app copy (writeSvg runs before --icons).
    return statSync(ico).mtimeMs >= statSync(ssot).mtimeMs;
  } catch {
    return false;
  }
}

function runIcons() {
  for (const app of ["laji-agent", "desktop", "laji-editor"]) {
    const cwd = resolve(lajiRoot, "apps", app);
    const genIcon = resolve(cwd, "scripts/gen-icon.mjs");
    if (!existsSync(genIcon)) continue;
    if (iconsFresh(cwd)) {
      console.log(`[sync-laji-logo] gen-icon — ${app} (up-to-date, skip)`);
      continue;
    }
    console.log(`[sync-laji-logo] gen-icon — ${app}`);
    const r = spawnSync(process.execPath, [genIcon], { cwd, stdio: "inherit", shell: false });
    if (r.status !== 0) process.exit(r.status ?? 1);
  }
}

function shouldWriteSvgTarget(relPath) {
  const m = /^apps\/([^/]+)\//.exec(relPath);
  if (!m) return true;
  return existsSync(resolve(lajiRoot, "apps", m[1]));
}

function runVscodeIcons() {
  const apply = resolve(lajiRoot, "apps/laji-vscode/apply-icons.mjs");
  const vendor = resolve(lajiRoot, "vendor/vscode");
  if (!existsSync(apply)) return;
  if (!existsSync(vendor)) {
    console.log("[sync-laji-logo] skip --vscode: vendor/vscode not present");
    return;
  }
  console.log("[sync-laji-logo] apply-icons.mjs");
  const r = spawnSync(process.execPath, [apply, vendor], { cwd: lajiRoot, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

for (const rel of SVG_TARGETS) {
  if (shouldWriteSvgTarget(rel)) writeSvg(rel);
}
if (monorepoRoot) {
  for (const rel of MONOREPO_SVG_TARGETS) writeSvg(rel, monorepoRoot);
} else {
  console.log("[sync-laji-logo] skip monorepo SVG copies (not in waf tree, e.g. laji-dev mirror)");
}
for (const rel of DIST_FAVICONS) {
  const out = resolve(lajiRoot, rel);
  if (existsSync(dirname(out))) writeSvg(rel);
}
writeAppLogo();

const argv = new Set(process.argv.slice(2));
if (argv.has("--icons")) runIcons();
if (argv.has("--vscode")) runVscodeIcons();

console.log("[sync-laji-logo] done");
