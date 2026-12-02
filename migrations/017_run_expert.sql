-- Run 创建时的 expert 选择；空 = registry active；`none` = 禁用 persona；否则为 expert id。
ALTER TABLE runs ADD COLUMN expert TEXT NOT NULL DEFAULT '';
