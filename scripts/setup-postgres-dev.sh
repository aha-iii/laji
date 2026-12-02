#!/usr/bin/env bash
# WSL/Ubuntu：安装 PostgreSQL、创建 nerve_agent 库与用户、执行控制面 migrations。
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${CONTROL_API_ENV:-$ROOT/services/control-api/.env}"

DB_NAME="${AGENT_PG_DB:-nerve_agent}"
DB_USER="${AGENT_PG_USER:-nerve}"
DB_PASS="${AGENT_PG_PASS:-nerve}"
DB_HOST="${AGENT_PG_HOST:-127.0.0.1}"
DB_PORT="${AGENT_PG_PORT:-5432}"

export DATABASE_URL="${DATABASE_URL:-postgres://${DB_USER}:${DB_PASS}@${DB_HOST}:${DB_PORT}/${DB_NAME}}"

run_psql() {
  sudo -u postgres psql -v ON_ERROR_STOP=1 "$@"
}

install_postgres() {
  if command -v pg_ctlcluster >/dev/null 2>&1 && [ -d /etc/postgresql ]; then
    echo "[setup-pg] postgresql server already installed ($(ls /etc/postgresql))"
    return 0
  fi
  echo "[setup-pg] installing postgresql server (apt)…"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y postgresql postgresql-contrib
}

start_postgres() {
  if ! command -v pg_ctlcluster >/dev/null 2>&1; then
    echo "[setup-pg] pg_ctlcluster not found after install" >&2
    exit 1
  fi
  local ver
  ver="$(ls /etc/postgresql 2>/dev/null | head -1 || true)"
  if [ -z "$ver" ]; then
    echo "[setup-pg] no cluster under /etc/postgresql" >&2
    exit 1
  fi
  if pg_ctlcluster "$ver" main status 2>/dev/null | grep -q online; then
    echo "[setup-pg] postgresql ${ver}/main already online"
    return 0
  fi
  echo "[setup-pg] starting postgresql ${ver}/main…"
  pg_ctlcluster "$ver" main start
  sleep 1
  pg_ctlcluster "$ver" main status
}

ensure_role_and_db() {
  echo "[setup-pg] ensuring role $DB_USER and database $DB_NAME…"
  run_psql -tc "SELECT 1 FROM pg_roles WHERE rolname = '${DB_USER}'" | grep -q 1 \
    || run_psql -c "CREATE USER ${DB_USER} WITH PASSWORD '${DB_PASS}';"

  run_psql -tc "SELECT 1 FROM pg_database WHERE datname = '${DB_NAME}'" | grep -q 1 \
    || run_psql -c "CREATE DATABASE ${DB_NAME} OWNER ${DB_USER};"

  run_psql -d "$DB_NAME" <<SQL
GRANT ALL ON SCHEMA public TO ${DB_USER};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO ${DB_USER};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO ${DB_USER};
SQL
}

write_env_database_url() {
  if [ ! -f "$ENV_FILE" ]; then
    echo "[setup-pg] warn: $ENV_FILE missing; skip env update" >&2
    return 0
  fi
  if grep -q '^DATABASE_URL=' "$ENV_FILE"; then
    # shellcheck disable=SC2016
    sed -i "s|^DATABASE_URL=.*|DATABASE_URL=${DATABASE_URL}|" "$ENV_FILE"
  else
    echo "DATABASE_URL=${DATABASE_URL}" >>"$ENV_FILE"
  fi
  echo "[setup-pg] updated DATABASE_URL in $ENV_FILE"
}

verify_tcp() {
  echo "[setup-pg] verifying TCP login…"
  PGPASSWORD="$DB_PASS" psql "$DATABASE_URL" -c 'SELECT 1 AS ok;' >/dev/null
}

main() {
  if [ "$(id -u)" -ne 0 ]; then
    echo "[setup-pg] re-run as root or with sudo: sudo bash $0" >&2
    exit 1
  fi

  install_postgres
  start_postgres
  ensure_role_and_db
  write_env_database_url

  echo "[setup-pg] applying migrations…"
  bash "$ROOT/scripts/apply-agent-migrations.sh"

  verify_tcp

  echo "[setup-pg] done."
  echo "[setup-pg] DATABASE_URL=${DATABASE_URL}"
  echo "[setup-pg] start API: bash $ROOT/scripts/run-control-api-dev.sh"
}

main "$@"
