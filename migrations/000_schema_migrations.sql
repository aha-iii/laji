-- 迁移版本表。store.migrate() 按文件序号逐个应用未记录的迁移，每个迁移在一个事务内执行。
-- 本文件自身每次启动都以幂等方式执行（IF NOT EXISTS）。
CREATE TABLE IF NOT EXISTS schema_migrations (
  version       INTEGER PRIMARY KEY,
  applied_at_ms INTEGER NOT NULL
);
