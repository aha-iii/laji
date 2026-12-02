#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
API="${CONTROL_API_URL:-http://127.0.0.1:8796}"
ENV_FILE="${CONTROL_API_ENV:-$ROOT/services/control-api/.env}"

if [ -z "${DATABASE_URL:-}" ] && [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi
EMAIL="${SMOKE_EMAIL:-smoke-$(date +%s)@example.com}"
PHONE="${SMOKE_PHONE:-+8613800138000}"
PASS="${SMOKE_PASSWORD:-correct-horse-battery-staple-99}"

echo "[smoke-console] health"
curl -sf "$API/health" | grep -q '"ok":true'

if [ -z "${DATABASE_URL:-}" ]; then
  echo "[smoke-console] skip registration (DATABASE_URL unset); health OK"
  exit 0
fi

echo "[smoke-console] migrations"
bash "$ROOT/scripts/apply-agent-migrations.sh"

echo "[smoke-console] register email path"
REG=$(curl -sf -X POST "$API/api/v1/auth/register/email" \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"tos_version\":\"2026-09-04\"}")
USER_ID=$(echo "$REG" | sed -n 's/.*"user_id":"\([^"]*\)".*/\1/p')
if [ -z "$USER_ID" ]; then
  echo "register failed: $REG" >&2
  exit 1
fi

CODE=$(psql "$DATABASE_URL" -Atc \
  "SELECT code_hash FROM agent_verification_codes WHERE target='$EMAIL' AND purpose='register' ORDER BY created_at DESC LIMIT 1" 2>/dev/null || true)
if [ -z "$CODE" ]; then
  echo "[smoke-console] NOTIFY_EMAIL_DRIVER=log — read OTP from control-api logs" >&2
  exit 0
fi

echo "[smoke-console] done (user_id=$USER_ID); full E2E requires log OTP driver"
exit 0
