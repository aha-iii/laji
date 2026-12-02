-- 模型网关 v1：用量计费与响应缓存。
--
-- usage        每次模型调用一行（含对话压缩的摘要调用与本地缓存命中）。由 Loop 在收到流末 usage 后写入；
--              Run 失败 / 取消前已完成的调用同样记录。workspace 过滤通过 run_id → runs.workspace_root。
--   profile           ModelConfig.profile；请求显式 provider/model_id 直连时为空串
--   cache_read_tokens 已包含在 input_tokens 内的 prompt cache 命中部分
--   cost_usd_micros   微美元（1 USD = 1_000_000）；型号无价格时 0
--   cached            1 = 响应来自 model_cache（token 与成本均为 0）
-- model_cache  `[model.cache]` 响应缓存：仅 无工具 且 temperature = 0 的请求。
--   cache_key         sha256(profile | provider | model_id | messages JSON) 的 hex
--   expires_at_ms     过期时间；读取时 expires_at_ms <= now 视为未命中，写入时顺带删除过期行
CREATE TABLE IF NOT EXISTS usage (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id            TEXT NOT NULL,
  profile           TEXT NOT NULL DEFAULT '',
  provider          TEXT NOT NULL,
  model_id          TEXT NOT NULL,
  input_tokens      INTEGER NOT NULL DEFAULT 0,
  output_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd_micros   INTEGER NOT NULL DEFAULT 0,
  cached            INTEGER NOT NULL DEFAULT 0,
  ts_ms             INTEGER NOT NULL,
  FOREIGN KEY (run_id) REFERENCES runs(run_id)
);

CREATE INDEX IF NOT EXISTS idx_usage_run ON usage(run_id);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage(ts_ms);

CREATE TABLE IF NOT EXISTS model_cache (
  cache_key      TEXT PRIMARY KEY,
  profile        TEXT NOT NULL DEFAULT '',
  response_text  TEXT NOT NULL,
  created_at_ms  INTEGER NOT NULL,
  expires_at_ms  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_model_cache_expires ON model_cache(expires_at_ms);
