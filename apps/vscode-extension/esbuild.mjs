// Build script: two bundles (extension host = node/cjs, webview = browser/iife)
// plus a copy of the gRPC contract into `dist/proto` (shared build step from
// `@laji/client-core`) so the packaged .vsix is self-contained and never reads
// .proto files from the repository.
import * as esbuild from "esbuild";
import { copyProtoTo } from "@laji/client-core/build/proto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveLajiPath } from "../../scripts/lib/laji-repo-root.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const protoDst = resolve(here, "dist/proto");

/** Shared client core, bundled from source (the package publishes TypeScript). */
const clientCore = resolveLajiPath(repoRoot, "packages/laji-client-core/src");
const agentUi = resolveLajiPath(repoRoot, "packages/laji-ui/src");
const markdownContract = resolveLajiPath(repoRoot, "packages/laji-markdown-contract/src");
const markdownRender = resolveLajiPath(repoRoot, "packages/laji-markdown-render/src");
const markdownRenderRoot = resolveLajiPath(repoRoot, "packages/laji-markdown-render");
const bridgeClient = resolveLajiPath(repoRoot, "packages/laji-bridge-client/src");
/** Agent 的设置页直接复用：renderer 里的 SettingsShell/SettingsView 只依赖 props 与 window.nerve。 */
const agentRenderer = resolve(here, "../laji-agent/src/renderer");
const agentShared = resolve(here, "../laji-agent/src/shared");
/** 模型连接测试是纯 fetch + 分类逻辑，与 Agent 主进程共用一份实现。 */
const agentMain = resolve(here, "../laji-agent/src/main");

/** One React copy for the IIFE webview; mixed 18/19 causes React error #31 at runtime. */
function reactAliases() {
  const root = (name) => resolve(repoRoot, "node_modules", name);
  return {
    react: root("react"),
    "react/jsx-runtime": root("react/jsx-runtime.js"),
    "react/jsx-dev-runtime": root("react/jsx-dev-runtime.js"),
    "react-dom": root("react-dom"),
    "react-dom/client": root("react-dom/client.js"),
  };
}

const alias = {
  "@laji/client-core/daemon": resolve(clientCore, "daemon"),
  "@laji/client-core/shared": resolve(clientCore, "shared"),
  "@laji/markdown-contract": markdownContract,
  "@laji/markdown-render": markdownRender,
  "@laji/ui": agentUi,
  "@laji/bridge-client/agent": resolve(bridgeClient, "agent-link.ts"),
  "@laji/agent-shared": agentShared,
  "@laji/agent-main": agentMain,
};
const webviewAlias = {
  ...alias,
  ...reactAliases(),
  "@nerve-ext/webview": agentUi,
  "@laji/agent-renderer": agentRenderer,
};

/** @type {import('esbuild').BuildOptions} */
const hostOptions = {
  entryPoints: [resolve(here, "src/extension.ts")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  outfile: resolve(here, "dist/extension.js"),
  // `vscode` is provided by the extension host; everything else is bundled.
  external: ["vscode"],
  alias,
  sourcemap: !production,
  minify: production,
  logLevel: "info",
  define: { "process.env.NODE_ENV": production ? '"production"' : '"development"' },
};

/** @type {import('esbuild').BuildOptions} */
const webviewOptions = {
  entryPoints: {
    webview: resolve(here, "webview/src/main.tsx"),
    settings: resolve(here, "webview/src/settings.tsx"),
  },
  bundle: true,
  platform: "browser",
  target: ["es2022", "chrome120"],
  format: "iife",
  outdir: resolve(here, "dist"),
  alias: webviewAlias,
  jsx: "automatic",
  // SkinSettings 复用 Agent renderer 的皮肤预览图（renderer/assets/*.png）。
  // webview 是单文件 IIFE，图片内联成 data URL 最省事（file loader 会拆出
  // 额外文件，还得在 webview 里解决资源 URI，不值当）。
  loader: { ".png": "dataurl", ".woff": "dataurl" },
  sourcemap: !production,
  minify: production,
  logLevel: "info",
  define: { "process.env.NODE_ENV": production ? '"production"' : '"development"' },
  plugins: [
    {
      name: "agent-ui-subpath",
      setup(build) {
        build.onResolve({ filter: /^@nerve\/agent-ui\// }, (args) => {
          const rel = args.path.replace(/^@nerve\/agent-ui\//, "");
          const base = resolve(agentUi, rel);
          for (const candidate of [
            base,
            ...[".tsx", ".ts", ".css"].map((ext) => base + ext),
            resolve(base, "index.ts"),
            resolve(base, "index.tsx"),
          ]) {
            if (existsSync(candidate) && statSync(candidate).isFile()) return { path: candidate };
          }
          return { path: base };
        });
      },
    },
  ],
};

function writeWebviewCss() {
  const markdownCss = resolveLajiPath(repoRoot, "packages/laji-markdown-render/src/styles/markdown.css");
  if (!existsSync(markdownCss)) {
    throw new Error(
      `missing ${markdownCss}; sync packages/laji-markdown-render to the dev mirror or set LAJI_DEV_REPO`,
    );
  }
  // 共享组件 CSS 已统一用 --laji-* 语义变量；Agent 面板跑在 VS Code webview 里，
  // 主题色由宿主以 inline style 写在 <html> 上，名字仍是 --vscode-*。
  // 这里从 Agent 的 theme.css 解析出全部 --laji-* 名单，生成别名块从宿主取值，
  // 名单随 theme.css 自动同步，无需手工维护。
  const themeCss = readFileSync(resolve(agentRenderer, "theme.css"), "utf8");
  const lajiVars = [...new Set([...themeCss.matchAll(/--laji-[a-z0-9-]+/g)].map((m) => m[0]))];
  const hostAliasBlock = `:root{\n${lajiVars
    .map((n) => `${n}:var(--vscode-${n.slice("--laji-".length)});`)
    .join("\n")}\n}`;
  const css = [
    hostAliasBlock,
    readFileSync(resolve(agentUi, "styles.css"), "utf8"),
    readFileSync(markdownCss, "utf8"),
    readFileSync(resolve(agentUi, "ui-styles.css"), "utf8"),
  ].join("\n");
  writeFileSync(resolve(here, "dist/webview.css"), css);
  // 设置页要与 Agent 一模一样：直接用 Agent 自己的 theme.css + app.css。
  writeFileSync(
    resolve(here, "dist/settings.css"),
    [
      forceThemeVars(readFileSync(resolve(agentRenderer, "theme.css"), "utf8")),
      readFileSync(resolve(agentRenderer, "app.css"), "utf8"),
    ].join("\n"),
  );
}

/**
 * 设置页里的 `--vscode-*` 必须能压过宿主注入。
 *
 * VS Code 把主题色写在 `<html style="--vscode-sideBar-background: ...">`（inline）。
 * 主手段是把 `data-theme` 落到 `body` 上（元素自身声明永远赢过继承值，见 settings.tsx），
 * 但 `body` 上还会继承 `html` 的 inline 值，对 `:root` 之外的写入再补一层 `!important`。
 */
function forceThemeVars(css) {
  return css.replace(
    /(\[data-theme="(?:dark|light)"\]\s*\{)([\s\S]*?)(\n\})/g,
    (_m, head, body, tail) =>
      head + body.replace(/^(\s*--[a-z0-9-]+:[^;]+);(\s*)$/gim, "$1 !important;$2") + tail,
  );
}

async function run() {
  copyProtoTo(protoDst);
  writeWebviewCss();
  if (watch) {
    const [host, web] = await Promise.all([
      esbuild.context(hostOptions),
      esbuild.context(webviewOptions),
    ]);
    await Promise.all([host.watch(), web.watch()]);
    console.log("[esbuild] watching extension + webview");
    return;
  }
  await Promise.all([esbuild.build(hostOptions), esbuild.build(webviewOptions)]);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
