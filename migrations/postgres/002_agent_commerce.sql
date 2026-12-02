-- Laji Console 控制面：套餐、订阅与用量（PostgreSQL）

-- 套餐定义
CREATE TABLE IF NOT EXISTS agent_plans (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code                  TEXT NOT NULL UNIQUE,
    name                  TEXT NOT NULL,
    max_seats             INT NOT NULL,
    monthly_token_quota   BIGINT NOT NULL DEFAULT 0,
    features_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 种子套餐：Free（个人默认）与 Team（占位，P1 定价）
INSERT INTO agent_plans (code, name, max_seats, monthly_token_quota, features_json)
VALUES
    (
        'free',
        'Free',
        1,
        0,
        '{"tier": "free"}'::jsonb
    ),
    (
        'team',
        'Team',
        10,
        0,
        '{"tier": "team", "placeholder": true}'::jsonb
    )
ON CONFLICT (code) DO NOTHING;

-- agent_orgs.plan_id 外键（agent_plans 在本文件创建）
ALTER TABLE agent_orgs
    DROP CONSTRAINT IF EXISTS agent_orgs_plan_id_fkey;

ALTER TABLE agent_orgs
    ADD CONSTRAINT agent_orgs_plan_id_fkey
    FOREIGN KEY (plan_id) REFERENCES agent_plans (id);

-- 组织订阅（Stripe 字段 P2 接入，P0 可空）
CREATE TABLE IF NOT EXISTS agent_subscriptions (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id                  UUID NOT NULL REFERENCES agent_orgs (id) ON DELETE CASCADE,
    plan_id                 UUID NOT NULL REFERENCES agent_plans (id),
    status                  TEXT NOT NULL DEFAULT 'active',
    stripe_customer_id      TEXT,
    stripe_subscription_id  TEXT,
    current_period_end      TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT agent_subscriptions_status_check CHECK (
        status IN ('active', 'trialing', 'past_due', 'canceled', 'incomplete')
    )
);

CREATE INDEX IF NOT EXISTS idx_agent_subscriptions_org_id ON agent_subscriptions (org_id);
CREATE INDEX IF NOT EXISTS idx_agent_subscriptions_plan_id ON agent_subscriptions (plan_id);

-- 按日、按模型 profile 聚合用量
CREATE TABLE IF NOT EXISTS agent_usage_daily (
    org_id          UUID NOT NULL REFERENCES agent_orgs (id) ON DELETE CASCADE,
    date            DATE NOT NULL,
    model_profile   TEXT NOT NULL,
    input_tokens    BIGINT NOT NULL DEFAULT 0,
    output_tokens   BIGINT NOT NULL DEFAULT 0,
    cost_micros     BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (org_id, date, model_profile)
);

CREATE INDEX IF NOT EXISTS idx_agent_usage_daily_org_date
    ON agent_usage_daily (org_id, date DESC);
