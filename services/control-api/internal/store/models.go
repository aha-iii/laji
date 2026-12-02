package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ModelProfile mirrors agent_model_profiles row fields used by control-api.
type ModelProfile struct {
	ID                uuid.UUID
	OrgID             uuid.UUID
	Name              string
	Label             string
	Provider          string
	ModelID           string
	BaseURL           string
	SecretRef         string
	Enabled           bool
	RoutingJSON       json.RawMessage
	SupportsTools     bool
	SupportsReasoning bool
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

// ModelProfileCreate holds fields for inserting a new profile.
type ModelProfileCreate struct {
	OrgID             uuid.UUID
	Name              string
	Label             string
	Provider          string
	ModelID           string
	BaseURL           string
	SecretRef         string
	Enabled           bool
	RoutingJSON       json.RawMessage
	SupportsTools     bool
	SupportsReasoning bool
}

// ModelProfilePatch holds optional fields for PATCH /models/{name}.
type ModelProfilePatch struct {
	Label       *string
	BaseURL     *string
	SecretRef   *string
	Enabled     *bool
	RoutingJSON json.RawMessage
	HasRouting  bool
}

// ModelStore persists agent_model_profiles via PostgreSQL.
type ModelStore struct {
	pool *pgxpool.Pool
}

// NewModelStore returns a ModelStore backed by pool.
func NewModelStore(pool *pgxpool.Pool) *ModelStore {
	return &ModelStore{pool: pool}
}

// ListByOrg returns all profiles for orgID ordered by name.
func (s *ModelStore) ListByOrg(ctx context.Context, orgID uuid.UUID) ([]ModelProfile, error) {
	const q = `
SELECT id, org_id, name, label, provider, model_id, base_url, secret_ref, enabled,
       routing_json, supports_tools, supports_reasoning, created_at, updated_at
FROM agent_model_profiles
WHERE org_id = $1
ORDER BY name ASC`

	rows, err := s.pool.Query(ctx, q, orgID)
	if err != nil {
		return nil, fmt.Errorf("list model profiles: %w", err)
	}
	defer rows.Close()

	var out []ModelProfile
	for rows.Next() {
		p, err := scanModelProfile(rows)
		if err != nil {
			return nil, fmt.Errorf("scan model profile: %w", err)
		}
		out = append(out, *p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list model profiles rows: %w", err)
	}
	return out, nil
}

// GetByName loads a profile by org and name.
func (s *ModelStore) GetByName(ctx context.Context, orgID uuid.UUID, name string) (*ModelProfile, error) {
	const q = `
SELECT id, org_id, name, label, provider, model_id, base_url, secret_ref, enabled,
       routing_json, supports_tools, supports_reasoning, created_at, updated_at
FROM agent_model_profiles
WHERE org_id = $1 AND name = $2`

	row := s.pool.QueryRow(ctx, q, orgID, name)
	p, err := scanModelProfile(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("get model profile: %w", err)
	}
	return p, nil
}

// Create inserts a new org-scoped model profile.
func (s *ModelStore) Create(ctx context.Context, in ModelProfileCreate) (*ModelProfile, error) {
	routing := in.RoutingJSON
	if len(routing) == 0 {
		routing = json.RawMessage(`{}`)
	}

	const q = `
INSERT INTO agent_model_profiles (
    org_id, name, label, provider, model_id, base_url, secret_ref, enabled,
    routing_json, supports_tools, supports_reasoning
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
RETURNING id, org_id, name, label, provider, model_id, base_url, secret_ref, enabled,
          routing_json, supports_tools, supports_reasoning, created_at, updated_at`

	row := s.pool.QueryRow(ctx, q,
		in.OrgID, in.Name, in.Label, in.Provider, in.ModelID, in.BaseURL, in.SecretRef,
		in.Enabled, routing, in.SupportsTools, in.SupportsReasoning,
	)
	p, err := scanModelProfile(row)
	if err != nil {
		return nil, fmt.Errorf("create model profile: %w", err)
	}
	return p, nil
}

// Update applies a partial patch to an existing profile.
func (s *ModelStore) Update(ctx context.Context, orgID uuid.UUID, name string, patch ModelProfilePatch) (*ModelProfile, error) {
	setParts := []string{"updated_at = now()"}
	args := []any{orgID, name}
	argN := 3

	if patch.Label != nil {
		setParts = append(setParts, fmt.Sprintf("label = $%d", argN))
		args = append(args, *patch.Label)
		argN++
	}
	if patch.BaseURL != nil {
		setParts = append(setParts, fmt.Sprintf("base_url = $%d", argN))
		args = append(args, *patch.BaseURL)
		argN++
	}
	if patch.SecretRef != nil {
		setParts = append(setParts, fmt.Sprintf("secret_ref = $%d", argN))
		args = append(args, *patch.SecretRef)
		argN++
	}
	if patch.Enabled != nil {
		setParts = append(setParts, fmt.Sprintf("enabled = $%d", argN))
		args = append(args, *patch.Enabled)
		argN++
	}
	if patch.HasRouting {
		setParts = append(setParts, fmt.Sprintf("routing_json = $%d", argN))
		routing := patch.RoutingJSON
		if len(routing) == 0 {
			routing = json.RawMessage(`{}`)
		}
		args = append(args, routing)
		argN++
	}

	if len(setParts) == 1 {
		return s.GetByName(ctx, orgID, name)
	}

	q := fmt.Sprintf(`
UPDATE agent_model_profiles
SET %s
WHERE org_id = $1 AND name = $2
RETURNING id, org_id, name, label, provider, model_id, base_url, secret_ref, enabled,
          routing_json, supports_tools, supports_reasoning, created_at, updated_at`, joinSQL(setParts))

	row := s.pool.QueryRow(ctx, q, args...)
	p, err := scanModelProfile(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("update model profile: %w", err)
	}
	return p, nil
}

func scanModelProfile(row rowScanner) (*ModelProfile, error) {
	var p ModelProfile
	if err := row.Scan(
		&p.ID,
		&p.OrgID,
		&p.Name,
		&p.Label,
		&p.Provider,
		&p.ModelID,
		&p.BaseURL,
		&p.SecretRef,
		&p.Enabled,
		&p.RoutingJSON,
		&p.SupportsTools,
		&p.SupportsReasoning,
		&p.CreatedAt,
		&p.UpdatedAt,
	); err != nil {
		return nil, err
	}
	return &p, nil
}

func joinSQL(parts []string) string {
	out := parts[0]
	for i := 1; i < len(parts); i++ {
		out += ", " + parts[i]
	}
	return out
}
