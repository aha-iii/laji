#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PG_DIR="$ROOT/migrations/postgres"
psql "${DATABASE_URL:?DATABASE_URL required}" -f "$PG_DIR/001_agent_identity.sql"
psql "$DATABASE_URL" -f "$PG_DIR/002_agent_commerce.sql"
psql "$DATABASE_URL" -f "$PG_DIR/003_agent_models.sql"
psql "$DATABASE_URL" -f "$PG_DIR/004_agent_refresh_tokens.sql"
echo "agent control-plane migrations applied"
