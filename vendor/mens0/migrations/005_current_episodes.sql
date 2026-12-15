CREATE INDEX IF NOT EXISTS episodes_by_session_snapshot
    ON episodes(workspace_id, session_root_run_id, revoked, created_at_ms DESC, id DESC);

CREATE TABLE IF NOT EXISTS episode_revisions (
    episode_id TEXT PRIMARY KEY REFERENCES episodes(id),
    observed_at_ms INTEGER NOT NULL
);

-- Old snapshots remain in episodes for inspection. Apply the recall limit only
-- after picking one active snapshot per workspace and session.
CREATE VIEW IF NOT EXISTS current_episodes AS
SELECT e.*, COALESCE(r.observed_at_ms, e.created_at_ms) AS activity_at_ms,
    (SELECT json_group_array(value) FROM (
        SELECT DISTINCT item.value FROM episodes prior
        JOIN json_each(CASE WHEN json_valid(prior.files_changed_json)
                            THEN prior.files_changed_json ELSE '[]' END) item
        WHERE prior.workspace_id = e.workspace_id
          AND prior.session_root_run_id = e.session_root_run_id AND prior.revoked = 0
          AND item.type = 'text'
        ORDER BY item.value
    )) AS recall_files_json
FROM episodes e
LEFT JOIN episode_revisions r ON r.episode_id = e.id
WHERE e.revoked = 0
  AND NOT EXISTS (
      SELECT 1 FROM episodes newer
      WHERE newer.workspace_id = e.workspace_id
        AND newer.session_root_run_id = e.session_root_run_id
        AND newer.revoked = 0
        AND (newer.created_at_ms, newer.id) > (e.created_at_ms, e.id)
  );
