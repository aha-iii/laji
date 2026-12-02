-- Laji Console 控制面：身份与组织（PostgreSQL）
-- 进程外执行：Nerve-agent/scripts/apply-agent-migrations.sh
-- 表前缀 agent_，与 lajid SQLite 迁移目录分离。

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 全局用户
CREATE TABLE IF NOT EXISTS agent_users (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email               TEXT NOT NULL UNIQUE,
    email_verified_at   TIMESTAMPTZ,
    phone_e164          TEXT UNIQUE,
    phone_verified_at   TIMESTAMPTZ,
    password_hash       TEXT,
    status              TEXT NOT NULL,
    display_name        TEXT,
    locale              TEXT NOT NULL DEFAULT 'zh-CN',
    tos_accepted_version TEXT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at       TIMESTAMPTZ,
    CONSTRAINT agent_users_status_check CHECK (
        status IN ('pending_email', 'pending_phone', 'active', 'suspended')
    )
);

CREATE INDEX IF NOT EXISTS idx_agent_users_status ON agent_users (status);

-- OTP / 验证码（哈希存储，明文不入库）
CREATE TABLE IF NOT EXISTS agent_verification_codes (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID REFERENCES agent_users (id) ON DELETE CASCADE,
    channel       TEXT NOT NULL,
    target        TEXT NOT NULL,
    purpose       TEXT NOT NULL,
    code_hash     TEXT NOT NULL,
    expires_at    TIMESTAMPTZ NOT NULL,
    consumed_at   TIMESTAMPTZ,
    attempt_count INT NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT agent_verification_codes_channel_check CHECK (
        channel IN ('email', 'sms')
    ),
    CONSTRAINT agent_verification_codes_purpose_check CHECK (
        purpose IN ('register', 'login', 'reset', 'bind_email', 'bind_phone')
    )
);

CREATE INDEX IF NOT EXISTS idx_agent_verification_codes_user_id
    ON agent_verification_codes (user_id);

-- 未消费验证码：按 target + purpose 查最新有效码
CREATE INDEX IF NOT EXISTS idx_agent_verification_codes_target_purpose_active
    ON agent_verification_codes (target, purpose)
    WHERE consumed_at IS NULL;

-- 租户组织（Personal / Team / Enterprise）
CREATE TABLE IF NOT EXISTS agent_orgs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug            TEXT NOT NULL UNIQUE,
    name            TEXT NOT NULL,
    type            TEXT NOT NULL,
    plan_id         UUID,
    trial_ends_at   TIMESTAMPTZ,
    owner_user_id   UUID NOT NULL REFERENCES agent_users (id),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT agent_orgs_type_check CHECK (
        type IN ('personal', 'team', 'enterprise')
    )
);

CREATE INDEX IF NOT EXISTS idx_agent_orgs_owner_user_id ON agent_orgs (owner_user_id);
CREATE INDEX IF NOT EXISTS idx_agent_orgs_type ON agent_orgs (type);

-- 组织成员与 Seat
CREATE TABLE IF NOT EXISTS agent_org_members (
    org_id          UUID NOT NULL REFERENCES agent_orgs (id) ON DELETE CASCADE,
    user_id         UUID NOT NULL REFERENCES agent_users (id) ON DELETE CASCADE,
    role            TEXT NOT NULL,
    seat_assigned   BOOLEAN NOT NULL DEFAULT false,
    invited_at      TIMESTAMPTZ,
    joined_at       TIMESTAMPTZ,
    PRIMARY KEY (org_id, user_id),
    CONSTRAINT agent_org_members_role_check CHECK (
        role IN ('owner', 'admin', 'member', 'billing')
    )
);

CREATE INDEX IF NOT EXISTS idx_agent_org_members_user_id ON agent_org_members (user_id);
