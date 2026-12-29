// Shared Vite resolve aliases for Nerve TypeScript clients.
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const defaultRoot = resolve(scriptsDir, "../..");

/** Prefer LAJI_DEV_REPO so laji-dev mirror runs Vite against the canonical repo tree. */
function resolveNerveRoot() {
  const fromEnv = process.env.LAJI_DEV_REPO?.trim();
  if (fromEnv && existsSync(fromEnv)) return resolve(fromEnv);
  return defaultRoot;
}

function packageRoots(root) {
  return {
    nerveRoot: root,
    agentUi: resolve(root, "packages/laji-ui/src"),
    workbench: resolve(root, "packages/laji-workbench/src"),
    clientCore: resolve(root, "packages/laji-client-core/src"),
    vsTree: resolve(root, "packages/vs-tree/src"),
    markdownContract: resolve(root, "packages/laji-markdown-contract/src"),
    markdownRender: resolve(root, "packages/laji-markdown-render/src"),
    markdownRenderRoot: resolve(root, "packages/laji-markdown-render"),
  };
}

/** @returns {import('vite').AliasOptions} */
export function nerveClientAliases() {
  const { agentUi, workbench, clientCore, vsTree, markdownContract, markdownRender, markdownRenderRoot } =
    packageRoots(resolveNerveRoot());
  return [
    { find: /^@laji\/ui\/(.*)$/, replacement: `${agentUi}/$1` },
    { find: /^@nerve\/agent-ui\/(.*)$/, replacement: `${agentUi}/$1` },
    { find: /^@laji\/workbench\/(.*)$/, replacement: `${workbench}/$1` },
    { find: /^@nerve\/workbench\/(.*)$/, replacement: `${workbench}/$1` },
    { find: /^@nerve-ext\/webview\/(.*)$/, replacement: `${agentUi}/$1` },
    { find: /^@laji\/client-core\/(.*)$/, replacement: `${clientCore}/$1` },
    { find: /^@nerve\/client-core\/(.*)$/, replacement: `${clientCore}/$1` },
    { find: /^@laji\/vs-tree\/(.*)$/, replacement: `${vsTree}/$1` },
    { find: "@laji/markdown-contract", replacement: markdownContract },
    // Must precede `@laji/markdown-render` or Vite resolves styles.css → src/styles.css (missing).
    { find: "@laji/markdown-render/styles.css", replacement: `${markdownRenderRoot}/src/styles/markdown.css` },
    { find: "@laji/markdown-render", replacement: markdownRender },
  ];
}

const { nerveRoot, agentUi, workbench, clientCore, vsTree, markdownContract, markdownRender, markdownRenderRoot } =
  packageRoots(defaultRoot);
export {
  nerveRoot,
  agentUi,
  workbench,
  clientCore,
  vsTree,
  markdownContract,
  markdownRender,
  markdownRenderRoot,
  resolveNerveRoot,
  packageRoots,
};
