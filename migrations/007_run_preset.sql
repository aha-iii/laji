-- Run 创建时选用的 capability preset 名；空 = 无 preset。
ALTER TABLE runs ADD COLUMN preset TEXT NOT NULL DEFAULT '';
