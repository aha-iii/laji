use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use mens0_contract::{EntityKind, MemoryError, MemoryResult};
use mens0_core::{entities_from_text, EntityLabel, EntityQuery};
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
        let query = EntityQuery::new(query);
        if query.is_empty() {
            return Ok(vec![]);
        }
        let conn = self
            .conn
            .lock()
            .map_err(|_| MemoryError("lock poison".into()))?;
        // Co-occurrence edges are historical. Only walk a connection when
        // an active fact still contains both entities. A revoked fact or an
        // obsolete substring match must not connect otherwise unrelated data.
        let entities = workspace_entities(&conn, workspace_id)?;
        let mut frontier: HashSet<&str> = entities
            .iter()
            .filter(|(label, _)| query.matches(label))
            .map(|(_, id)| id.as_str())
            .collect();
        let mut visited = frontier.clone();
        let mut semantic_ids = HashSet::new();
        if frontier.is_empty() {
            return Ok(Vec::new());
        }

        // One indexed lookup per layer, including direct hits at depth zero.
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT s.id, s.content
             FROM semantic_entity_links AS link
             JOIN semantic_entries AS s ON s.id = link.semantic_id
             WHERE link.entity_id IN (SELECT value FROM json_each(?1))
               AND s.workspace_id = ?2 AND s.revoked = 0",
            )
            .map_err(|e| MemoryError(e.to_string()))?;
        for depth in 0..=max_hops {
            let ids = serde_json::to_string(&frontier).map_err(|e| MemoryError(e.to_string()))?;
            let rows = stmt
                .query_map(params![ids, workspace_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| MemoryError(e.to_string()))?;
            let mut next = HashSet::new();
            for row in rows {
                let (id, content) = row.map_err(|e| MemoryError(e.to_string()))?;
                if semantic_ids.contains(&id) {
                    continue;
                }
                let labels = entities_from_text(&content);
                let live = labels
                    .iter()
                    .filter_map(|entity| entities.get(&entity.label).map(String::as_str));
                if !live.clone().any(|eid| frontier.contains(eid)) {
                    continue;
                }
                semantic_ids.insert(id);
                if depth < max_hops {
                    next.extend(live.filter(|eid| visited.insert(*eid)));
                }
            }
            if next.is_empty() {
                break;
            }
            frontier = next;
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

fn workspace_entities(
    conn: &Connection,
    workspace_id: &str,
) -> MemoryResult<HashMap<String, String>> {
    let mut stmt = conn
        .prepare("SELECT label, id FROM memory_entities WHERE workspace_id = ?1")
        .map_err(|e| MemoryError(e.to_string()))?;
    let rows = stmt
        .query_map([workspace_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|e| MemoryError(e.to_string()))?;
    rows.collect::<Result<_, _>>()
        .map_err(|e| MemoryError(e.to_string()))
}
