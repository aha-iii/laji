#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
API_DIR="$ROOT/services/control-api"
ENV_FILE="${CONTROL_API_ENV:-$API_DIR/.env}"

if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
  echo "[control-api] loaded $ENV_FILE"
else
  echo "[control-api] warn: $ENV_FILE not found; set DATABASE_URL / JWT_* manually" >&2
fi

export PATH="${PATH:-/snap/bin:/usr/local/go/bin:$HOME/go/bin}"

cd "$API_DIR"
exec go run ./cmd/control-api
