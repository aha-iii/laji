package store

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestModelStore_CRUDIntegration(t *testing.T) {
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		t.Skip("DATABASE_URL not set")
	}

	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pool: %v", err)
	}
	defer pool.Close()

	orgID := uuid.New()
	_, err = pool.Exec(ctx, `
INSERT INTO agent_users (id, email, password_hash, status, tos_accepted_version)
VALUES ($1, $2, 'hash', 'active', 'v1')
ON CONFLICT (email) DO NOTHING`, uuid.New(), orgID.String()+"@models-test.nerve")
	if err != nil {
		t.Fatalf("seed user: %v", err)
	}
	_, err = pool.Exec(ctx, `
INSERT INTO agent_orgs (id, slug, name, type, owner_user_id)
VALUES ($1, $2, 'Models Test Org', 'personal', (SELECT id FROM agent_users WHERE email = $3 LIMIT 1))
ON CONFLICT (slug) DO NOTHING`, orgID, "models-test-"+orgID.String()[:8], orgID.String()+"@models-test.nerve")
	if err != nil {
		t.Fatalf("seed org: %v", err)
	}

	s := NewModelStore(pool)
	name := "itest-" + orgID.String()[:8]

	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM agent_model_profiles WHERE org_id = $1`, orgID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM agent_orgs WHERE id = $1`, orgID)
	})

	created, err := s.Create(ctx, ModelProfileCreate{
		OrgID:         orgID,
		Name:          name,
		Label:         "Integration Test",
		Provider:      "openai_compatible",
		ModelID:       "gpt-4o-mini",
		BaseURL:       "https://api.example.com/v1",
		SecretRef:     "TEST_API_KEY",
		Enabled:       true,
		SupportsTools: true,
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if created.Name != name {
		t.Fatalf("created name = %q", created.Name)
	}

	list, err := s.ListByOrg(ctx, orgID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(list) == 0 {
		t.Fatal("expected at least one profile")
	}

	label := "Updated Label"
	enabled := false
	updated, err := s.Update(ctx, orgID, name, ModelProfilePatch{
		Label:   &label,
		Enabled: &enabled,
	})
	if err != nil {
		t.Fatalf("update: %v", err)
	}
	if updated.Label != label || updated.Enabled {
		t.Fatalf("update result = %+v", updated)
	}

	got, err := s.GetByName(ctx, orgID, name)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got == nil || got.UpdatedAt.Before(created.CreatedAt.Add(-time.Second)) {
		t.Fatalf("get = %+v", got)
	}
}
