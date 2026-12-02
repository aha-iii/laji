#!/usr/bin/env bash
# 开发环境种子用户（仅本地；勿用于生产）。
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
fi

: "${DATABASE_URL:?DATABASE_URL required (source services/control-api/.env)}"

DEV_EMAIL="${DEV_SEED_EMAIL:-lucongming@local.dev}"
DEV_NAME="${DEV_SEED_DISPLAY_NAME:-lucongming}"
DEV_PASS="${DEV_SEED_PASSWORD:-lucongming@0108}"

if [ "${#DEV_PASS}" -lt 12 ]; then
  echo "[seed-dev-user] password must be >= 12 chars" >&2
  exit 1
fi

export PATH="${PATH:-/usr/local/go/bin:$HOME/go/bin}"
HASH="$(cd "$API_DIR" && go run ./cmd/seed-hash-password/main.go "$DEV_PASS")"

echo "[seed-dev-user] upsert user email=$DEV_EMAIL display_name=$DEV_NAME"

psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<SQL
BEGIN;

INSERT INTO agent_users (
    id,
    email,
    email_verified_at,
    phone_e164,
    phone_verified_at,
    password_hash,
    status,
    display_name,
    tos_accepted_version
)
VALUES (
    'a1000000-0000-4000-8000-000000000001'::uuid,
    '${DEV_EMAIL}',
    now(),
    '+8613800000108',
    now(),
    '${HASH}',
    'active',
    '${DEV_NAME}',
    '2026-09-04'
)
ON CONFLICT (email) DO UPDATE SET
    password_hash = EXCLUDED.password_hash,
    status = 'active',
    display_name = EXCLUDED.display_name,
    email_verified_at = COALESCE(agent_users.email_verified_at, now()),
    phone_verified_at = COALESCE(agent_users.phone_verified_at, now()),
    updated_at = now();

WITH u AS (
    SELECT id FROM agent_users WHERE email = '${DEV_EMAIL}'
),
free_plan AS (
    SELECT id FROM agent_plans WHERE code = 'free' LIMIT 1
),
ins_org AS (
    INSERT INTO agent_orgs (id, slug, name, type, plan_id, owner_user_id)
    SELECT
        'b1000000-0000-4000-8000-000000000001'::uuid,
        'lucongming',
        '${DEV_NAME}',
        'personal',
        free_plan.id,
        u.id
    FROM u, free_plan
    WHERE NOT EXISTS (SELECT 1 FROM agent_orgs o WHERE o.owner_user_id = u.id AND o.type = 'personal')
    RETURNING id
),
org AS (
    SELECT id FROM ins_org
    UNION ALL
    SELECT o.id FROM agent_orgs o
    JOIN u ON u.id = o.owner_user_id
    WHERE o.type = 'personal'
    LIMIT 1
)
INSERT INTO agent_org_members (org_id, user_id, role, seat_assigned, joined_at)
SELECT org.id, u.id, 'owner', true, now()
FROM org, u
ON CONFLICT (org_id, user_id) DO UPDATE SET
    role = 'owner',
    seat_assigned = true,
    joined_at = COALESCE(agent_org_members.joined_at, now());

INSERT INTO agent_subscriptions (org_id, plan_id, status)
SELECT org.id, free_plan.id, 'active'
FROM (
    SELECT o.id FROM agent_orgs o
    JOIN agent_users u ON u.id = o.owner_user_id
    WHERE u.email = '${DEV_EMAIL}' AND o.type = 'personal'
    LIMIT 1
) org
CROSS JOIN (SELECT id FROM agent_plans WHERE code = 'free' LIMIT 1) free_plan
WHERE NOT EXISTS (
    SELECT 1 FROM agent_subscriptions s WHERE s.org_id = org.id AND s.status = 'active'
);

COMMIT;
SQL

echo "[seed-dev-user] OK"
echo "[seed-dev-user] login email: ${DEV_EMAIL}"
echo "[seed-dev-user] password:    ${DEV_PASS}"
