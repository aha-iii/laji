-- Refresh token sessions (hashed JWT, revocable on logout / rotation).
-- 进程外执行：Nerve-agent/scripts/apply-agent-migrations.sh

CREATE TABLE IF NOT EXISTS agent_refresh_tokens (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES agent_users (id) ON DELETE CASCADE,
    token_hash  TEXT NOT NULL UNIQUE,
    expires_at  TIMESTAMPTZ NOT NULL,
    revoked_at  TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_refresh_tokens_user_id
    ON agent_refresh_tokens (user_id);

CREATE INDEX IF NOT EXISTS idx_agent_refresh_tokens_active
    ON agent_refresh_tokens (token_hash)
    WHERE revoked_at IS NULL;
