#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "== Laji full rename under $ROOT =="

if [ "${RENAME_TEXT_ONLY:-}" != "1" ]; then

rename_dir() {
  local from="$1" to="$2"
  if [ -d "$from" ] && [ "$from" != "$to" ]; then
    if [ -d "$to" ]; then
      return 0
    fi
    mv "$from" "$to"
    echo "dir: $from -> $to"
  fi
}

# --- Phase 1: directories ---
rename_dir proto/nerve proto/laji

for d in crates/laji-*; do
  [ -d "$d" ] || continue
  base="${d#crates/laji-}"
  rename_dir "$d" "crates/laji-${base}"
done

rename_dir apps/laji-eval apps/laji-eval
rename_dir apps/lajid apps/lajid
rename_dir apps/laji apps/laji
rename_dir apps/laji-editor apps/laji-editor
rename_dir apps/laji-agent apps/laji-agent
rename_dir apps/laji-vscode apps/laji-vscode

# Drop stale cortex-* trees when laji-* already exists (e.g. partial copy).
for pair in "laji-editor:laji-editor" "laji-agent:laji-agent" "laji-vscode:laji-vscode"; do
  old="${pair%%:*}"
  new="${pair#*:}"
  if [ -d "apps/${old}" ] && [ -d "apps/${new}" ]; then
    rm -rf "apps/${old}" 2>/dev/null || echo "warn: could not remove apps/${old} (in use); delete manually"
  fi
done

rename_dir packages/laji-ui packages/laji-ui
rename_dir packages/laji-client-core packages/laji-client-core
rename_dir packages/laji-bridge-client packages/laji-bridge-client
rename_dir packages/laji-workbench packages/laji-workbench
rename_dir packages/laji-plugin-sdk packages/laji-plugin-sdk

[ -f scripts/start-laji.sh ] && mv scripts/start-laji.sh scripts/start-laji.sh
[ -f scripts/start-laji.ps1 ] && mv scripts/start-laji.ps1 scripts/start-laji.ps1
[ -f start-laji.bat ] && mv start-laji.bat start-laji.bat
[ -f services/cursor-inference-proxy/patch-laji-prompt.mjs ] && \
  mv services/cursor-inference-proxy/patch-laji-prompt.mjs services/cursor-inference-proxy/patch-laji-prompt.mjs

for f in apps/laji-agent/build/laji-path.ps1 apps/desktop/build/laji-path.ps1; do
  [ -f "$f" ] && mv "$f" "${f/nerve-path/laji-path}"
done

for app in apps/laji-agent apps/laji-editor apps/desktop; do
  for f in "$app/src/main/laji-paths.ts" "$app/src/main/laji-paths.test.ts"; do
    [ -f "$f" ] && mv "$f" "${f/laji-paths/laji-paths}"
  done
done

find packs/plugins -name 'laji.plugin.toml' 2>/dev/null | while read -r f; do
  mv "$f" "${f/laji.plugin.toml/laji.plugin.toml}"
done

fi

echo "== Phase 2: text replacements =="

EXCLUDE_DIRS=(target node_modules vendor/vscode dist .git)

should_skip() {
  local f="$1"
  for ex in "${EXCLUDE_DIRS[@]}"; do
    case "$f" in *"/${ex}/"*|*"/${ex}") return 0 ;; esac
  done
  return 1
}

PAIRS=(
  'laji-orchestration|laji-orchestration'
  'laji_orchestration|laji_orchestration'
  'laji-extensions|laji-extensions'
  'laji_extensions|laji_extensions'
  'laji-protocol|laji-protocol'
  'laji_protocol|laji_protocol'
  'laji-runtime|laji-runtime'
  'laji_runtime|laji_runtime'
  'laji-context|laji-context'
  'laji_context|laji_context'
  'laji-planner|laji-planner'
  'laji_planner|laji_planner'
  'laji-eval|laji-eval'
  'laji_eval|laji_eval'
  'laji-plugin|laji-plugin'
  'laji_plugin|laji_plugin'
  'laji-memory|laji-memory'
  'laji_memory|laji_memory'
  'laji-model|laji-model'
  'laji_model|laji_model'
  'laji-policy|laji-policy'
  'laji_policy|laji_policy'
  'laji-tools|laji-tools'
  'laji_tools|laji_tools'
  'laji-store|laji-store'
  'laji_store|laji_store'
  'laji-index|laji-index'
  'laji_index|laji_index'
  'laji-edit|laji-edit'
  'laji_edit|laji_edit'
  'laji-core|laji-core'
  'laji_core|laji_core'
  'laji-mcp|laji-mcp'
  'laji_mcp|laji_mcp'
  'laji-paths|laji-paths'
  'laji-clients|laji-clients'
  'laji-vscode|laji-vscode'
  'laji-desktop|laji-desktop'
  'laji-ui|laji-ui'
  'laji-client-core|laji-client-core'
  'laji-bridge-client|laji-bridge-client'
  'laji-workbench|laji-workbench'
  'laji-plugin-sdk|laji-plugin-sdk'
  'lajid|lajid'
  'lajid|lajid'
  '@laji/console|@laji/console'
  '@laji/ui|@laji/ui'
  '@laji/client-core|@laji/client-core'
  '@laji/bridge-client|@laji/bridge-client'
  '@laji/plugin-sdk|@laji/plugin-sdk'
  '@laji/workbench|@laji/workbench'
  'laji.agent.v1|laji.agent.v1'
  'laji/agent/v1|laji/agent/v1'
  'proto/laji/|proto/laji/'
  'LAJI_|LAJI_'
  'Get-LajiRuntimePaths|Get-LajiRuntimePaths'
  'lajiDataRoot|lajiDataRoot'
  'lajiRoot|lajiRoot'
  'laji-editor|laji-editor'
  'laji-agent|laji-agent'
  'laji-vscode|laji-vscode'
  'patch-laji-prompt|patch-laji-prompt'
  'patchLajiPrompt|patchLajiPrompt'
  'start-laji|start-laji'
  'start_laji|start_laji'
  'min_laji|min_laji'
  'com.nerve.laji|com.nerve.laji'
  'com.nerve.laji|com.nerve.laji'
  'Nerve.Laji|Nerve.Laji'
  'nd-ui-laji|nd-ui-laji'
  'settings.uiStyle.laji|settings.uiStyle.laji'
  'data-ui-style="laji"|data-ui-style="laji"'
  '.laji-server|.laji-server'
  'laji-path.ps1|laji-path.ps1'
  'laji.plugin.toml|laji.plugin.toml'
  'github.com/laji/|github.com/laji/'
  'github.com/laji/agent-control|github.com/laji/agent-control'
  'extensions/laji|extensions/laji'
  'laji-ci|laji-ci'
  'laji-desktop-v|laji-desktop-v'
  'updates.example.invalid/laji|updates.example.invalid/laji'
  'Laji Agent|Laji Agent'
  'Laji Editor|Laji Editor'
  'Laji SkillHub|Laji SkillHub'
  'Laji contributors|Laji contributors'
  'Laji timeline|Laji timeline'
  'Laji 时间线|Laji 时间线'
  'Laji, at your service|Laji, at your service'
  'Laji，我帮你|Laji，我帮你'
  'You are Laji|You are Laji'
  'Laji Workspace|Laji Workspace'
  'Laji plugin|Laji plugin'
  'Laji runtime|Laji runtime'
  'Laji desktop|Laji desktop'
  'Laji local daemon|Laji local daemon'
  'Laji 专用|Laji 专用'
  'Laji 本地|Laji 本地'
  'Laji session|Laji session'
  'laji-demo-|laji-demo-'
  'laji-local|laji-local'
  'laji-model-profiles|laji-model-profiles'
  'AGENT_SCHEME = "laji-agent"|AGENT_SCHEME = "laji-agent"'
  'EDITOR_SCHEME = "laji-editor"|EDITOR_SCHEME = "laji-editor"'
  'LEGACY_DESKTOP_SCHEME|LEGACY_DESKTOP_SCHEME'
  'schemes:\n      - laji-agent|schemes:\n      - laji-agent'
  'schemes:\n      - laji-editor|schemes:\n      - laji-editor'
  'laji://|laji://'
  'UiStyle = "laji"|UiStyle = "laji"'
  'uiStyle: "laji"|uiStyle: "laji"'
  'productName: "Laji"|productName: "Laji"'
  'productName: "Laji Editor"|productName: "Laji Editor"'
  'nameShort": "Laji"|nameShort": "Laji"'
  'nameLong": "Laji"|nameLong": "Laji"'
  'dataFolderName": ".laji"|dataFolderName": ".laji"'
  'darwinBundleIdentifier": "com.nerve.laji"|darwinBundleIdentifier": "com.nerve.laji"'
  'win32AppUserModelId": "Nerve.Laji"|win32AppUserModelId": "Nerve.Laji"'
  'win32DirName": "Laji"|win32DirName": "Laji"'
  'Laji Console|Laji Console'
  'Laji|Laji'
  'laji|laji'
)

apply_pairs() {
  local file="$1"
  local content orig pair from to
  content="$(cat "$file")"
  orig="$content"
  for pair in "${PAIRS[@]}"; do
    from="${pair%%|*}"
    to="${pair#*|}"
    content="${content//${from}/${to}}"
  done
  if [ "$content" != "$orig" ]; then
    printf '%s' "$content" > "$file"
  fi
}

while IFS= read -r -d '' f; do
  should_skip "$f" && continue
  case "$f" in
    *.png|*.ico|*.jpg|*.gif|*.woff|*.woff2|*.ttf|*.eot|*.zip|*.gz|*.wasm|*.node|*.exe|*.dll|*.so|*.dylib|*.lock)
      continue ;;
  esac
  apply_pairs "$f"
done < <(
  find "$ROOT" \
    \( -path "$ROOT/target" -o -path "$ROOT/node_modules" -o -path "$ROOT/vendor/vscode" -o -path "$ROOT/dist" -o -path "$ROOT/.git" \) -prune -o \
    -type f -print0
)

rm -f Cargo.lock package-lock.json

echo "== Done =="
