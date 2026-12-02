#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

if [ -z "${CURSOR_API_KEY:-}" ]; then
  echo "CURSOR_API_KEY is required" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WS="${LAJI_AB_WORKSPACE:-/mnt/d/workspace/waf}"
OUT_DIR="${LAJI_AB_OUT:-/tmp/laji-cursor-ab-$(date +%Y%m%d-%H%M%S)}"
PROXY_PORT="${CURSOR_INFERENCE_PORT:-8787}"
PROXY_BASE=""
LAJI_BIN="${LAJI_BIN:-$ROOT/target/release/laji}"
CFG_DIR="$OUT_DIR/config"
mkdir -p "$OUT_DIR" "$CFG_DIR"

cat >"$CFG_DIR/config.toml" <<EOF
[model]
provider = "openai_compatible"
model_id = "composer-2.5"
base_url = "http://127.0.0.1:${PROXY_PORT}/v1"
api_key = "laji-local"
api_key_required = false

[permissions]
mode = "read_only"
EOF

export LAJI_CONFIG_DIR="$CFG_DIR"
export LAJI_DATA_DIR="$OUT_DIR/data"
mkdir -p "$LAJI_DATA_DIR"

PROXY_PID=""
PROXY_STARTED_BY_US=0
cleanup() {
  if [ "$PROXY_STARTED_BY_US" = 1 ] && [ -n "$PROXY_PID" ] && kill -0 "$PROXY_PID" 2>/dev/null; then
    kill "$PROXY_PID" 2>/dev/null || true
    wait "$PROXY_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

try_existing_proxy() {
  local bases=(
    "${CURSOR_INFERENCE_BASE:-}"
    "http://127.0.0.1:8787/v1"
    "http://127.0.0.1:8080/v1"
  )
  for b in "${bases[@]}"; do
    [ -z "$b" ] && continue
    if curl -sf "${b}/chat/completions" -H "Authorization: Bearer laji-local" \
      -H "Content-Type: application/json" \
      -d '{"model":"composer-2.5","messages":[{"role":"user","content":"ping"}],"max_tokens":8}' \
      >/dev/null 2>&1; then
      PROXY_BASE="$b"
      export PROXY_BASE
      sed -i "s|base_url = \".*\"|base_url = \"${PROXY_BASE}\"|" "$CFG_DIR/config.toml"
      echo "reuse proxy $PROXY_BASE" >>"$OUT_DIR/summary.txt"
      return 0
    fi
  done
  return 1
}

start_proxy() {
  if try_existing_proxy; then
    return 0
  fi
  export HOST="127.0.0.1"
  export PORT="$PROXY_PORT"
  export DEFAULT_MODEL="composer-2.5"
  export CURSOR_EMIT_TOOL_CALLS="false"
  cd "$ROOT/services/cursor-inference-proxy"
  if [ ! -d node_modules ]; then
    bash "$ROOT/scripts/setup-cursor-proxy-wsl.sh"
  fi
  npm run start >"$OUT_DIR/proxy.log" 2>&1 &
  PROXY_PID=$!
  PROXY_STARTED_BY_US=1
  local attempt=0
  for _ in $(seq 1 45); do
    attempt=$((attempt + 1))
    if [ -f "$OUT_DIR/proxy.log" ]; then
      local listened
      listened="$(grep -oE 'listening on http://[^[:space:]]+' "$OUT_DIR/proxy.log" 2>/dev/null | head -1 | sed 's|listening on ||' || true)"
      if [ -n "$listened" ]; then
        PROXY_BASE="${listened%/}/v1"
        export PROXY_BASE
        sed -i "s|base_url = \".*\"|base_url = \"${PROXY_BASE}\"|" "$CFG_DIR/config.toml"
      fi
    fi
    if [ -n "$PROXY_BASE" ]; then
      if curl -sf "${PROXY_BASE}/models" -H "Authorization: Bearer laji-local" >/dev/null 2>&1; then
        return 0
      fi
      if curl -sf "${PROXY_BASE%/v1}/health" >/dev/null 2>&1; then
        return 0
      fi
      # Upstream may not expose /models; log line is enough after a short settle.
      if [ "$attempt" -ge 8 ]; then
        return 0
      fi
    fi
    sleep 1
  done
  echo "proxy failed to start; see $OUT_DIR/proxy.log" >&2
  tail -n 30 "$OUT_DIR/proxy.log" >&2 || true
  exit 1
}

cursor_chat() {
  local id="$1"
  local user_msg="$2"
  local sys_msg="You are a helpful assistant. Reply in Simplified Chinese. Be clear and concise: state the main point first, then brief supporting detail. Do not use numbered section headings like ### 1. unless the user asked. No tool calls."
  python3 - "$id" "$sys_msg" "$user_msg" <<'PY' >"$OUT_DIR/cursor_${id}.txt" 2>"$OUT_DIR/cursor_${id}.err"
import json, os, sys, urllib.request

run_id, system, user = sys.argv[1], sys.argv[2], sys.argv[3]
base = os.environ["PROXY_BASE"]
payload = {
    "model": "composer-2.5",
    "messages": [
        {"role": "system", "content": system},
        {"role": "user", "content": user},
    ],
    "temperature": 0.3,
    "max_tokens": 1200,
}
req = urllib.request.Request(
    f"{base}/chat/completions",
    data=json.dumps(payload).encode(),
    headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer laji-local",
    },
    method="POST",
)
with urllib.request.urlopen(req, timeout=180) as resp:
    data = json.load(resp)
print(data["choices"][0]["message"]["content"])
PY
}

laji_chat() {
  local id="$1"
  local mode="$2"
  local user_msg="$3"
  local extra=()
  if [ "$mode" = "chat" ]; then
    extra=(--chat)
  else
    extra=(--read-only)
  fi
  "$LAJI_BIN" run "${extra[@]}" --workspace "$WS" \
    --provider openai_compatible --model composer-2.5 \
    "$user_msg" >"$OUT_DIR/laji_${id}.stdout" 2>"$OUT_DIR/laji_${id}.stderr" || true
  cp "$OUT_DIR/laji_${id}.stdout" "$OUT_DIR/laji_${id}.txt" 2>/dev/null || true
}

start_proxy
export PROXY_BASE
echo "proxy_base=$PROXY_BASE" >>"$OUT_DIR/summary.txt"

# Scenarios: id | laji_mode | user prompt
run_case() {
  local id="$1"
  local mode="$2"
  shift 2
  local prompt="$*"
  echo "=== case $id ===" | tee -a "$OUT_DIR/summary.txt"
  echo "prompt: $prompt" >>"$OUT_DIR/summary.txt"
  cursor_chat "$id" "$prompt" || echo "(cursor failed)" >>"$OUT_DIR/summary.txt"
  laji_chat "$id" "$mode" "$prompt"
  {
    echo "--- cursor ($id) chars=$(wc -c <"$OUT_DIR/cursor_${id}.txt" 2>/dev/null || echo 0) ---"
    head -c 4000 "$OUT_DIR/cursor_${id}.txt" 2>/dev/null || echo "(empty)"
    echo
    echo "--- laji ($id) chars=$(wc -c <"$OUT_DIR/laji_${id}.txt" 2>/dev/null || echo 0) ---"
    head -c 4000 "$OUT_DIR/laji_${id}.txt" 2>/dev/null || echo "(empty)"
    echo
  } >>"$OUT_DIR/summary.txt"
}

: >"$OUT_DIR/summary.txt"
run_case daily chat "Redis 和 Memcached 怎么选？用 2～4 句说明倾向即可，不要 ### 编号标题。"
run_case explain readonly "为什么 wide 的 Mermaid 流程图在聊天里有时右侧被裁切？只解释原因，不要改代码，不要 flow 围栏。"
run_case arch readonly "用简短说明描述 MCP 接入：组件、数据流、一项关键取舍。可用一张小表或一段 mermaid，不要写 11 段自测结构。"

echo "DONE out=$OUT_DIR"
cat "$OUT_DIR/summary.txt"
