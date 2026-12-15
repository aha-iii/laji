use std::collections::HashSet;
use std::sync::Mutex;

use mens0_contract::{EntityKind, MemoryError, MemoryResult};
use mens0_core::{entities_from_text, entity_matches_query, EntityLabel};
use rusqlite::{params, Connection};
use uuid::Uuid;

use super::util::now_ms;

pub struct GraphRepo<'a> {
    pub conn: &'a Mutex<Connection>,
}

impl GraphRepo<'_> {
    pub fn index_semantic(
        &self,
        workspace_id: &str,
        semantic_id: &str,
        content: &str,
    ) -> MemoryResult<u32> {
        let labels = entities_from_text(content);
        if labels.is_empty() {
            return Ok(0);
        }
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        let mut entity_ids = Vec::new();
        for label in &labels {
            let id = upsert_entity(&conn, workspace_id, label)?;
            link_semantic_entity(&conn, semantic_id, &id)?;
            entity_ids.push(id);
        }
        for i in 0..entity_ids.len() {
            for j in (i + 1)..entity_ids.len() {
                link_edge(
                    &conn,
                    workspace_id,
                    &entity_ids[i],
                    &entity_ids[j],
                    "co_occurs",
                    1.0,
                )?;
            }
        }
        Ok(labels.len() as u32)
    }

    pub fn semantic_ids_multihop(
        &self,
        workspace_id: &str,
        query: &str,
        max_hops: u32,
    ) -> MemoryResult<Vec<String>> {
        if max_hops == 0 {
            return Ok(vec![]);
        }
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        let seeds = seed_entity_ids(&conn, workspace_id, query)?;
        if seeds.is_empty() {
            return Ok(vec![]);
        }
        let mut visited: HashSet<String> = seeds.iter().cloned().collect();
        let mut frontier = seeds;
        for _ in 0..max_hops {
            let mut next = Vec::new();
            for eid in &frontier {
                for nb in neighbor_ids(&conn, workspace_id, eid)? {
                    if visited.insert(nb.clone()) {
                        next.push(nb);
                    }
                }
            }
            if next.is_empty() {
                break;
            }
            frontier = next;
        }
        let mut semantic_ids = HashSet::new();
        for eid in visited {
            for sid in semantic_ids_for_entity(&conn, &eid)? {
                semantic_ids.insert(sid);
            }
        }
        Ok(semantic_ids.into_iter().collect())
    }
}

fn upsert_entity(
    conn: &Connection,
    workspace_id: &str,
    label: &EntityLabel,
) -> MemoryResult<String> {
    let kind = match label.kind {
        EntityKind::Path => "path",
        EntityKind::Topic => "topic",
        EntityKind::Tool => "tool",
    };
    let existing: Option<String> = conn
        .query_row(
            "SELECT id FROM memory_entities WHERE workspace_id = ?1 AND kind = ?2 AND label = ?3",
            params![workspace_id, kind, label.label],
            |r| r.get(0),
        )
        .ok();
    if let Some(id) = existing {
        return Ok(id);
    }
    let id = Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO memory_entities (id, workspace_id, kind, label, created_at_ms) VALUES (?1,?2,?3,?4,?5)",
        params![id, workspace_id, kind, label.label, now_ms()],
    )
    .map_err(|e| MemoryError(e.to_string()))?;
    Ok(id)
}

fn link_semantic_entity(conn: &Connection, semantic_id: &str, entity_id: &str) -> MemoryResult<()> {
    conn.execute(
        "INSERT OR IGNORE INTO semantic_entity_links (semantic_id, entity_id) VALUES (?1,?2)",
        params![semantic_id, entity_id],
    )
    .map_err(|e| MemoryError(e.to_string()))?;
    Ok(())
}

fn link_edge(
    conn: &Connection,
    workspace_id: &str,
    from: &str,
    to: &str,
    rel: &str,
    weight: f32,
) -> MemoryResult<()> {
    let id = Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO memory_edges (id, workspace_id, from_entity_id, to_entity_id, rel, weight, created_at_ms)
         VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![id, workspace_id, from, to, rel, weight, now_ms()],
    )
    .map_err(|e| MemoryError(e.to_string()))?;
    Ok(())
}

fn seed_entity_ids(
    conn: &Connection,
    workspace_id: &str,
    query: &str,
) -> MemoryResult<Vec<String>> {
    let mut stmt = conn
        .prepare("SELECT id, label FROM memory_entities WHERE workspace_id = ?1")
        .map_err(|e| MemoryError(e.to_string()))?;
    let rows = stmt
        .query_map(params![workspace_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|e| MemoryError(e.to_string()))?;
    let mut out = Vec::new();
    for row in rows {
        let (id, label) = row.map_err(|e| MemoryError(e.to_string()))?;
        if entity_matches_query(&label, query) {
            out.push(id);
        }
    }
    Ok(out)
}

fn neighbor_ids(
    conn: &Connection,
    workspace_id: &str,
    entity_id: &str,
) -> MemoryResult<Vec<String>> {
    let mut stmt = conn
        .prepare(
            "SELECT to_entity_id FROM memory_edges WHERE workspace_id = ?1 AND from_entity_id = ?2
             UNION SELECT from_entity_id FROM memory_edges WHERE workspace_id = ?1 AND to_entity_id = ?2",
        )
        .map_err(|e| MemoryError(e.to_string()))?;
    let rows = stmt
        .query_map(params![workspace_id, entity_id], |row| {
            row.get::<_, String>(0)
        })
        .map_err(|e| MemoryError(e.to_string()))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| MemoryError(e.to_string()))?);
    }
    Ok(out)
}

fn semantic_ids_for_entity(conn: &Connection, entity_id: &str) -> MemoryResult<Vec<String>> {
    let mut stmt = conn
        .prepare("SELECT semantic_id FROM semantic_entity_links WHERE entity_id = ?1")
        .map_err(|e| MemoryError(e.to_string()))?;
    let rows = stmt
        .query_map(params![entity_id], |row| row.get::<_, String>(0))
        .map_err(|e| MemoryError(e.to_string()))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| MemoryError(e.to_string()))?);
    }
    Ok(out)
}
