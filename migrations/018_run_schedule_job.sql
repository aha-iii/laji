-- Desktop 定时任务 CreateRun.schedule_job_id；空 = 普通会话。
ALTER TABLE runs ADD COLUMN schedule_job_id TEXT NOT NULL DEFAULT '';
