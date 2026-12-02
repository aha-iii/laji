package store

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// AuditStore writes agent_audit_events rows.
type AuditStore struct {
	pool *pgxpool.Pool
}

// NewAuditStore returns an AuditStore backed by pool.
func NewAuditStore(pool *pgxpool.Pool) *AuditStore {
	return &AuditStore{pool: pool}
}

// Insert records an org-scoped audit event for actorUserID.
func (s *AuditStore) Insert(ctx context.Context, orgID, actorUserID uuid.UUID, action, resourceType, resourceID string, metadata map[string]any, ip string) error {
	meta := metadata
	if meta == nil {
		meta = map[string]any{}
	}
	raw, err := json.Marshal(meta)
	if err != nil {
		return fmt.Errorf("marshal audit metadata: %w", err)
	}

	const q = `
INSERT INTO agent_audit_events (org_id, actor_user_id, action, resource_type, resource_id, metadata_json, ip)
VALUES ($1, $2, $3, $4, $5, $6, $7)`

	if _, err := s.pool.Exec(ctx, q, orgID, actorUserID, action, resourceType, resourceID, raw, ip); err != nil {
		return fmt.Errorf("insert audit event: %w", err)
	}
	return nil
}
