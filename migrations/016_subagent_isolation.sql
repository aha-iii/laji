-- Sub-agent isolation metadata on spawn edges.

ALTER TABLE agent_spawn_edges ADD COLUMN isolation TEXT NOT NULL DEFAULT 'handoff';
ALTER TABLE agent_spawn_edges ADD COLUMN child_workspace TEXT;
