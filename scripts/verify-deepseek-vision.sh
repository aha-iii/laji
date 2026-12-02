#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

# Probe DeepSeek Chat Completions with a 1x1 PNG to see which model ids accept vision input.
# Usage:
#   DEEPSEEK_API_KEY=sk-... bash scripts/verify-deepseek-vision.sh
#   bash scripts/verify-deepseek-vision.sh /mnt/c/Users/EDY/AppData/Local/laji/config.toml

CONFIG_PATH="${1:-}"
API_KEY="${DEEPSEEK_API_KEY:-${NERVE_MODEL_DEEPSEEK:-}}"

if [ -z "$API_KEY" ] && [ -n "$CONFIG_PATH" ] && [ -f "$CONFIG_PATH" ]; then
  API_KEY="$(grep -E '^api_key\s*=' "$CONFIG_PATH" | head -n1 | sed -E 's/^api_key\s*=\s*"([^"]+)".*/\1/')"
fi

if [ -z "$API_KEY" ]; then
  echo "error: set DEEPSEEK_API_KEY or pass config.toml with api_key" >&2
  exit 2
fi

BASE_URL="${DEEPSEEK_BASE_URL:-https://api.deepseek.com/v1}"
# 1x1 PNG
IMG_B64="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
DATA_URL="data:image/png;base64,${IMG_B64}"

probe_model() {
  local model="$1"
  local body http code
  body="$(cat <<EOF
{
  "model": "${model}",
  "max_tokens": 32,
  "messages": [{
    "role": "user",
    "content": [
      {"type": "text", "text": "Reply with exactly OK if you received an image."},
      {"type": "image_url", "image_url": {"url": "${DATA_URL}"}}
    ]
  }]
}
EOF
)"
  http="$(curl -sS -o /tmp/deepseek-vision-probe.json -w "%{http_code}" \
    -H "Authorization: Bearer ${API_KEY}" \
    -H "Content-Type: application/json" \
    -d "$body" \
    "${BASE_URL%/}/chat/completions")"
  code="$http"
  echo "=== model=${model} http=${code} ==="
  if [ "$code" = "200" ]; then
    python3 - <<'PY' 2>/dev/null || cat /tmp/deepseek-vision-probe.json
import json
with open("/tmp/deepseek-vision-probe.json", encoding="utf-8") as f:
    d = json.load(f)
msg = d.get("choices", [{}])[0].get("message", {}).get("content", "")
print("content:", (msg or "").strip()[:200])
PY
    return 0
  fi
  python3 - <<'PY' 2>/dev/null || head -c 400 /tmp/deepseek-vision-probe.json
import json
with open("/tmp/deepseek-vision-probe.json", encoding="utf-8") as f:
    try:
        d = json.load(f)
    except json.JSONDecodeError:
        print(open("/tmp/deepseek-vision-probe.json").read()[:400])
    else:
        err = d.get("error", d)
        print("error:", err if isinstance(err, str) else err.get("message", err))
PY
  return 1
}

fail=0
for m in deepseek-chat deepseek-flash deepseek-v4-flash-vision-exp; do
  if ! probe_model "$m"; then
    fail=1
  fi
  echo
done

exit "$fail"
