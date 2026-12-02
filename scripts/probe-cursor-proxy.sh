#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

printf '%s\n' '{"model":"composer-2.5","messages":[{"role":"user","content":"Say pong only"}],"max_tokens":16}' >/tmp/cursor-chat.json

echo "=== /health ==="
curl -s http://127.0.0.1:8787/health
echo

echo "=== /v1/models (first 400 chars) ==="
curl -s http://127.0.0.1:8787/v1/models | head -c 400
echo

echo "=== /v1/chat/completions ==="
curl -s -w "\nHTTP:%{http_code}\n" http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  --data @/tmp/cursor-chat.json
