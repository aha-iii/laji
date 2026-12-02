#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${LAJI_AB_OUT:-/tmp/laji-deepseek-ab}"
mkdir -p "$OUT"

WIN_CFG="${LAJI_DESKTOP_CONFIG:-/mnt/c/Users/EDY/AppData/Local/laji}"
if [ -f "$WIN_CFG/config.toml" ]; then
  export LAJI_CONFIG_DIR="$WIN_CFG"
  mkdir -p "$OUT/data"
  export LAJI_DATA_DIR="$OUT/data"
  echo "using desktop config: $LAJI_CONFIG_DIR (data=$LAJI_DATA_DIR)" >>"$OUT/setup.log"
elif [ -n "${DEEPSEEK_API_KEY:-}" ] || [ -n "${NERVE_MODEL_DEEPSEEK:-}" ]; then
  CFG="$OUT/config"
  mkdir -p "$CFG" "$OUT/data"
  KEY_ENV="DEEPSEEK_API_KEY"
  if [ -z "${DEEPSEEK_API_KEY:-}" ] && [ -n "${NERVE_MODEL_DEEPSEEK:-}" ]; then
    KEY_ENV="NERVE_MODEL_DEEPSEEK"
  fi
  cat >"$CFG/config.toml" <<EOF
[model]
provider = "openai_compatible"
model_id = "deepseek-chat"
base_url = "https://api.deepseek.com/v1"
api_key_env = "${KEY_ENV}"

[permissions]
mode = "auto"
EOF
  export LAJI_CONFIG_DIR="$CFG"
  export LAJI_DATA_DIR="$OUT/data"
else
  echo "No DeepSeek env and no desktop config at $WIN_CFG/config.toml" >&2
  exit 1
fi

export LAJI_USE_DAEMON=0
LAJI="$ROOT/target/release/laji"
WS="/mnt/d/workspace/waf"
PY="$ROOT/scripts/cursor_agent_chat.py"

laji_run() {
  local id="$1"
  local mode="$2"
  shift 2
  local extra=()
  if [ "$mode" = auto ]; then
    extra=(-y)
  else
    extra=(--read-only)
  fi
  export LAJI_DATA_DIR="$OUT/data_${id}"
  mkdir -p "$LAJI_DATA_DIR"
  "$LAJI" run "${extra[@]}" --workspace "$WS" \
    "$@" >"$OUT/laji_${id}.md" 2>"$OUT/laji_${id}.err" || true
}

cursor_run() {
  local id="$1"
  shift
  if [ -z "${CURSOR_API_KEY:-}" ]; then
    echo "(skipped: no CURSOR_API_KEY)" >"$OUT/cursor_${id}.md"
    return 0
  fi
  CURSOR_API_KEY="$CURSOR_API_KEY" python3 "$PY" "$*" >"$OUT/cursor_${id}.md" 2>"$OUT/cursor_${id}.err" || true
}

append_report() {
  local id="$1"
  local prompt="$2"
  {
    echo "===== $id ====="
    echo "**prompt:** $prompt"
    echo
    echo "### Cursor API（薄 system，可选）"
    cat "$OUT/cursor_${id}.md" 2>/dev/null || echo "(none)"
    echo
    echo "### Laji Auto + deepseek-chat（完整 envelope，-y）"
    cat "$OUT/laji_${id}.md" 2>/dev/null || echo "(empty)"
    if [ -s "$OUT/laji_${id}.err" ]; then
      echo
      echo "<details><summary>laji stderr</summary>"
      echo
      echo '```'
      tail -n 15 "$OUT/laji_${id}.err"
      echo '```'
      echo "</details>"
    fi
    echo
  } >>"$OUT/report.md"
}

P1="Redis 和 Memcached 怎么选？用 2～4 句说明倾向即可，不要 ### 编号标题。不要调用工具。"
P2="为什么 wide 的 Mermaid 流程图在聊天里有时右侧被裁切？只解释原因，不要改代码，不要 flow 围栏。不要调用工具。"
P3="简短说明 MCP 接入：组件、数据流、一项关键取舍。可用小表或 mermaid，不要 11 段自测结构。不要调用工具。"

: >"$OUT/report.md"
echo "Laji: daily=Auto -y; explain/arch=Read-only; model=deepseek-chat; LAJI_CONFIG_DIR=$LAJI_CONFIG_DIR" >>"$OUT/report.md"
echo >>"$OUT/report.md"

cursor_run daily "$P1"
laji_run daily auto "$P1"
append_report daily "$P1"

cursor_run explain "$P2"
laji_run explain readonly "$P2"
append_report explain "$P2"

cursor_run arch "$P3"
laji_run arch readonly "$P3"
append_report arch "$P3"

echo "DONE $OUT/report.md"
wc -c "$OUT"/laji_*.md "$OUT"/cursor_*.md 2>/dev/null || true
