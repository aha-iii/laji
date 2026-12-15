-- 条目向量缓存：召回重排先查本表，缺失的才调 embedding 网关。

-- 它不是记忆内容的一部分：条目正文改了，`content_hash` 就对不上，自动失效重算；
-- 换 embedding 模型（`model` 不同）也自然 miss。整表删除只损失一次重算，不影响正确性。

CREATE TABLE IF NOT EXISTS entry_embeddings (
    entry_id TEXT PRIMARY KEY NOT NULL,
    model TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    dim INTEGER NOT NULL,
    vec BLOB NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_entry_embeddings_model ON entry_embeddings (model);
