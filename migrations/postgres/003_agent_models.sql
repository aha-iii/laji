-- Laji Console 控制面：模型配置与审计（PostgreSQL）

-- Org 级模型 profile（CreateRun 仅传 name；密钥通过 secret_ref 引用）
CREATE TABLE IF NOT EXISTS agent_model_profiles (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id              UUID NOT NULL REFERENCES agent_orgs (id) ON DELETE CASCADE,
    name                TEXT NOT NULL,
    label               TEXT NOT NULL,
    provider            TEXT NOT NULL,
    model_id            TEXT NOT NULL,
    base_url            TEXT NOT NULL DEFAULT '',
    secret_ref          TEXT NOT NULL DEFAULT '',
    enabled             BOOLEAN NOT NULL DEFAULT true,
    routing_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
    supports_tools      BOOLEAN NOT NULL DEFAULT true,
    supports_reasoning  BOOLEAN NOT NULL DEFAULT false,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, name)
);

CREATE INDEX IF NOT EXISTS idx_agent_model_profiles_org_enabled
    ON agent_model_profiles (org_id, enabled);

-- 组织审计事件
CREATE TABLE IF NOT EXISTS agent_audit_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id          UUID NOT NULL REFERENCES agent_orgs (id) ON DELETE CASCADE,
    actor_user_id   UUID REFERENCES agent_users (id) ON DELETE SET NULL,
    action          TEXT NOT NULL,
    resource_type   TEXT NOT NULL DEFAULT '',
    resource_id     TEXT NOT NULL DEFAULT '',
    metadata_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    ip              TEXT NOT NULL DEFAULT '',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_audit_events_org_created
    ON agent_audit_events (org_id, created_at DESC);
