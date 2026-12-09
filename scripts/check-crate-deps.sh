#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail

# 校验 Nerve-agent workspace 关键依赖方向（非完整 cargo-deny 替代）。
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CLI_TOML="$ROOT/apps/laji/Cargo.toml"

# 仅检查 `[dependencies]` 与 `[target.*.dependencies]`（忽略 `[dev-dependencies]` 与注释），
# 避免测试辅助依赖触发误报。
has_dep() {
  local toml="$1"
  local dep="$2"
  [ -f "$toml" ] || return 1
  awk -v dep="$dep" '
    /^[[:space:]]*#/ { next }
    /^[[:space:]]*\[/ {
      section = $0
      gsub(/^[[:space:]]*\[|\][[:space:]]*$/, "", section)
      in_deps = (section == "dependencies" || section ~ /\.dependencies$/ || section == "build-dependencies") && (section !~ /dev-dependencies/)
      next
    }
    in_deps {
      line = $0
      sub(/#.*$/, "", line)
      if (line ~ "^[[:space:]]*" dep "[[:space:]]*=" || line ~ "package[[:space:]]*=[[:space:]]*\"" dep "\"") {
        found = 1
        exit 0
      }
    }
    END { exit (found ? 0 : 1) }
  ' "$toml"
}

if has_dep "$CLI_TOML" 'laji-runtime'; then
  echo "error: CLI must not depend on laji-runtime" >&2
  exit 1
fi
if has_dep "$CLI_TOML" 'laji-tools'; then
  echo "error: CLI must not depend on laji-tools" >&2
  exit 1
fi
if has_dep "$CLI_TOML" 'laji-mcp'; then
  echo "error: CLI must not depend on laji-mcp (MCP servers live in the daemon)" >&2
  exit 1
fi
if has_dep "$CLI_TOML" 'laji-edit'; then
  echo "error: CLI must not depend on laji-edit (file edits and restores happen in the daemon)" >&2
  exit 1
fi
if has_dep "$CLI_TOML" 'laji-index'; then
  echo "error: CLI must not depend on laji-index (indexing runs in the daemon; use IndexStatus/RebuildIndex RPC)" >&2
  exit 1
fi

# 代码索引只依赖 core + store（DDL 所有权）：tools / runtime 依赖它，反向依赖会成环。
INDEX_TOML="$ROOT/crates/laji-index/Cargo.toml"
for forbidden in laji-runtime laji-tools laji-context laji-protocol laji-model laji-edit laji-mcp; do
  if has_dep "$INDEX_TOML" "$forbidden"; then
    echo "error: laji-index must not depend on $forbidden" >&2
    exit 1
  fi
done

# context 保持 Domain 层：repo map / 片段由 runtime 注入，不得直接依赖 index。
CONTEXT_TOML="$ROOT/crates/laji-context/Cargo.toml"
for forbidden in laji-index laji-runtime laji-tools laji-store; do
  if has_dep "$CONTEXT_TOML" "$forbidden"; then
    echo "error: laji-context must not depend on $forbidden" >&2
    exit 1
  fi
done

# 编辑管线只依赖 core：tools / runtime / store 依赖它，反向依赖会成环。
EDIT_TOML="$ROOT/crates/laji-edit/Cargo.toml"
for forbidden in laji-runtime laji-tools laji-store laji-protocol laji-context laji-index laji-mcp; do
  if has_dep "$EDIT_TOML" "$forbidden"; then
    echo "error: laji-edit must not depend on $forbidden" >&2
    exit 1
  fi
done

# MCP 适配层只依赖 core：不得反向依赖 runtime / tools，否则形成环。
MCP_TOML="$ROOT/crates/laji-mcp/Cargo.toml"
for forbidden in laji-runtime laji-tools laji-store laji-protocol laji-index laji-edit; do
  if has_dep "$MCP_TOML" "$forbidden"; then
    echo "error: laji-mcp must not depend on $forbidden" >&2
    exit 1
  fi
done

# 评测 harness 是叶子：可依赖 runtime / tools / store / context / index / model / policy / core，
# 但任何非 eval crate（含 daemon 与 CLI）都不得依赖它，否则评测专用的回放客户端会进入产品二进制。
for toml in "$ROOT"/crates/*/Cargo.toml "$ROOT"/apps/*/Cargo.toml; do
  case "$toml" in
    */laji-eval/Cargo.toml) continue ;;
  esac
  if has_dep "$toml" 'laji-eval'; then
    echo "error: $(basename "$(dirname "$toml")") must not depend on laji-eval" >&2
    exit 1
  fi
done
EVAL_TOML="$ROOT/crates/laji-eval/Cargo.toml"
for forbidden in laji-mcp laji-protocol; do
  if has_dep "$EVAL_TOML" "$forbidden"; then
    echo "error: laji-eval must not depend on $forbidden (no IPC / MCP in the harness)" >&2
    exit 1
  fi
done

echo "crate dependency check passed"
