#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail
: "${CURSOR_API_KEY:?CURSOR_API_KEY required}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="/tmp/laji-cursor-ab-full"
mkdir -p "$OUT"
CFG="$OUT/config"
mkdir -p "$CFG" "$OUT/data"

cat >"$CFG/config.toml" <<EOF
[model]
provider = "cursor"
model_id = "composer-2.5"

[model.cursor]
api_key = "${CURSOR_API_KEY}"
mode = "agent"
api_base = "https://api.cursor.com"

[permissions]
mode = "read_only"
EOF

export LAJI_CONFIG_DIR="$CFG"
export LAJI_DATA_DIR="$OUT/data"
LAJI="$ROOT/target/release/laji"
WS="/mnt/d/workspace/waf"
PY="$ROOT/scripts/cursor_agent_chat.py"

run_pair() {
  local id="$1"
  local laji_mode="$2"
  shift 2
  local prompt="$*"
  echo "===== $id =====" | tee -a "$OUT/report.md"
  echo "**prompt:** $prompt" >>"$OUT/report.md"
  echo >>"$OUT/report.md"
  echo "### Cursor API（薄 system + Cloud Agents）" >>"$OUT/report.md"
  CURSOR_API_KEY="$CURSOR_API_KEY" python3 "$PY" "$prompt" >"$OUT/cursor_${id}.md" 2>"$OUT/cursor_${id}.err" || true
  cat "$OUT/cursor_${id}.md" >>"$OUT/report.md"
  echo >>"$OUT/report.md"
  echo "### Laji（$laji_mode + 完整 envelope）" >>"$OUT/report.md"
  local extra=()
  [ "$laji_mode" = chat ] && extra=(--chat) || extra=(--read-only)
  "$LAJI" run "${extra[@]}" --workspace "$WS" "$prompt" >"$OUT/laji_${id}.md" 2>"$OUT/laji_${id}.err" || true
  cat "$OUT/laji_${id}.md" >>"$OUT/report.md"
  echo >>"$OUT/report.md"
}

: >"$OUT/report.md"
run_pair daily chat "Redis 和 Memcached 怎么选？用 2～4 句说明倾向即可，不要 ### 编号标题。"
run_pair explain readonly "为什么 wide 的 Mermaid 流程图在聊天里有时右侧被裁切？只解释原因，不要改代码，不要 flow 围栏。"
run_pair arch readonly "简短说明 MCP 接入：组件、数据流、一项关键取舍。可用小表或 mermaid，不要 11 段自测结构。"

echo "Wrote $OUT/report.md"
