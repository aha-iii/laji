-- 轻量知识图：实体 / 边 / semantic 关联（多跳 recall 用）。

CREATE TABLE IF NOT EXISTS memory_entities (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    UNIQUE (workspace_id, kind, label)
);

CREATE INDEX IF NOT EXISTS idx_memory_entities_ws ON memory_entities (workspace_id, label);

CREATE TABLE IF NOT EXISTS memory_edges (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL,
    from_entity_id TEXT NOT NULL,
    to_entity_id TEXT NOT NULL,
    rel TEXT NOT NULL,
    weight REAL NOT NULL DEFAULT 1.0,
    created_at_ms INTEGER NOT NULL,
    FOREIGN KEY (from_entity_id) REFERENCES memory_entities(id),
    FOREIGN KEY (to_entity_id) REFERENCES memory_entities(id)
);

CREATE INDEX IF NOT EXISTS idx_memory_edges_from ON memory_edges (workspace_id, from_entity_id);
CREATE INDEX IF NOT EXISTS idx_memory_edges_to ON memory_edges (workspace_id, to_entity_id);

CREATE TABLE IF NOT EXISTS semantic_entity_links (
    semantic_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    PRIMARY KEY (semantic_id, entity_id),
    FOREIGN KEY (semantic_id) REFERENCES semantic_entries(id),
    FOREIGN KEY (entity_id) REFERENCES memory_entities(id)
);

CREATE INDEX IF NOT EXISTS idx_semantic_entity_entity ON semantic_entity_links (entity_id);
