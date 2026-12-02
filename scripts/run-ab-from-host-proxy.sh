#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail

: "${CURSOR_API_KEY:?CURSOR_API_KEY required}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="/tmp/laji-cursor-ab-manual"
mkdir -p "$OUT"
GW="$(ip route show default 2>/dev/null | awk '{print $3}' | head -1)"
PROXY_BASE="${CURSOR_INFERENCE_BASE:-http://${GW:-127.0.0.1}:8080/v1}"
export PROXY_BASE
echo "PROXY_BASE=$PROXY_BASE" | tee "$OUT/proxy.txt"

CFG="$OUT/config"
mkdir -p "$CFG" "$OUT/data"
cat >"$CFG/config.toml" <<EOF
[model]
provider = "openai_compatible"
model_id = "composer-2.5"
base_url = "$PROXY_BASE"
api_key = "laji-local"
api_key_required = false
[permissions]
mode = "read_only"
EOF
export LAJI_CONFIG_DIR="$CFG"
export LAJI_DATA_DIR="$OUT/data"
LAJI="$ROOT/target/release/laji"
WS="/mnt/d/workspace/waf"

cursor_one() {
  local id="$1"
  shift
  PROXY_BASE="$PROXY_BASE" python3 - "$*" <<'PY' | tee "$OUT/cursor_${id}.txt"
import json, os, sys, urllib.request
user = sys.argv[1]
base = os.environ["PROXY_BASE"]
sys_msg = (
    "You are a helpful assistant. Reply in Simplified Chinese. "
    "Lead with the answer; keep it scannable. No ### numbered sections unless asked."
)
payload = {
    "model": "composer-2.5",
    "messages": [{"role": "system", "content": sys_msg}, {"role": "user", "content": user}],
    "temperature": 0.3,
    "max_tokens": 900,
}
req = urllib.request.Request(
    f"{base}/chat/completions",
    data=json.dumps(payload).encode(),
    headers={"Content-Type": "application/json", "Authorization": "Bearer laji-local"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=180) as resp:
    data = json.load(resp)
print(data["choices"][0]["message"]["content"])
PY
}

laji_one() {
  local id="$1"
  local mode="$2"
  shift 2
  local extra=()
  [ "$mode" = chat ] && extra=(--chat) || extra=(--read-only)
  "$LAJI" run "${extra[@]}" --workspace "$WS" \
    --provider openai_compatible --model composer-2.5 \
    "$*" >"$OUT/laji_${id}.txt" 2>"$OUT/laji_${id}.err" || true
}

P1="Redis 和 Memcached 怎么选？用 2～4 句说明倾向即可，不要 ### 编号标题。"
P2="为什么 wide 的 Mermaid 流程图在聊天里有时右侧被裁切？只解释原因，不要改代码。"
P3="简短说明 MCP 接入：组件、数据流、一项关键取舍。可用小表或 mermaid，不要 11 段自测结构。"

echo "=== daily ===" | tee "$OUT/summary.txt"
cursor_one daily "$P1"
laji_one daily chat "$P1"
echo "=== explain ===" | tee -a "$OUT/summary.txt"
cursor_one explain "$P2"
laji_one explain readonly "$P2"
echo "=== arch ===" | tee -a "$OUT/summary.txt"
cursor_one arch "$P3"
laji_one arch readonly "$P3"

for id in daily explain arch; do
  echo "--- $id cursor ($(wc -c <"$OUT/cursor_${id}.txt" 2>/dev/null || echo 0) bytes) ---" >>"$OUT/summary.txt"
  head -c 3500 "$OUT/cursor_${id}.txt" >>"$OUT/summary.txt" 2>/dev/null || true
  echo >>"$OUT/summary.txt"
  echo "--- $id laji ($(wc -c <"$OUT/laji_${id}.txt" 2>/dev/null || echo 0) bytes) ---" >>"$OUT/summary.txt"
  head -c 3500 "$OUT/laji_${id}.txt" >>"$OUT/summary.txt" 2>/dev/null || true
  echo >>"$OUT/summary.txt"
done
echo "OUT=$OUT"
cat "$OUT/summary.txt"
