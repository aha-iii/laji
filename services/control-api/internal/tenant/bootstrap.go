// Package tenant bootstraps org membership for newly activated users.
package tenant

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

var slugSanitizer = regexp.MustCompile(`[^a-z0-9-]+`)

// BootstrapPersonalOrg creates a personal org, owner membership, and free subscription.
func BootstrapPersonalOrg(ctx context.Context, db *pgxpool.Pool, userID uuid.UUID, displayName string) (uuid.UUID, error) {
	if displayName == "" {
		displayName = "Personal"
	}

	var freePlanID uuid.UUID
	if err := db.QueryRow(ctx, `SELECT id FROM agent_plans WHERE code = 'free' LIMIT 1`).Scan(&freePlanID); err != nil {
		return uuid.Nil, fmt.Errorf("load free plan: %w", err)
	}

	slug, err := uniquePersonalSlug(ctx, db, displayName, userID)
	if err != nil {
		return uuid.Nil, err
	}

	tx, err := db.Begin(ctx)
	if err != nil {
		return uuid.Nil, fmt.Errorf("begin bootstrap tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var orgID uuid.UUID
	const insertOrg = `
INSERT INTO agent_orgs (slug, name, type, plan_id, owner_user_id)
VALUES ($1, $2, 'personal', $3, $4)
RETURNING id`
	if err := tx.QueryRow(ctx, insertOrg, slug, displayName, freePlanID, userID).Scan(&orgID); err != nil {
		return uuid.Nil, fmt.Errorf("insert personal org: %w", err)
	}

	const insertMember = `
INSERT INTO agent_org_members (org_id, user_id, role, seat_assigned, joined_at)
VALUES ($1, $2, 'owner', true, now())`
	if _, err := tx.Exec(ctx, insertMember, orgID, userID); err != nil {
		return uuid.Nil, fmt.Errorf("insert org owner member: %w", err)
	}

	const insertSub = `
INSERT INTO agent_subscriptions (org_id, plan_id, status)
VALUES ($1, $2, 'active')`
	if _, err := tx.Exec(ctx, insertSub, orgID, freePlanID); err != nil {
		return uuid.Nil, fmt.Errorf("insert free subscription: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return uuid.Nil, fmt.Errorf("commit bootstrap tx: %w", err)
	}
	return orgID, nil
}

func uniquePersonalSlug(ctx context.Context, db *pgxpool.Pool, displayName string, userID uuid.UUID) (string, error) {
	base := slugSanitizer.ReplaceAllString(strings.ToLower(strings.TrimSpace(displayName)), "-")
	base = strings.Trim(base, "-")
	if base == "" {
		base = "user"
	}
	if len(base) > 40 {
		base = base[:40]
	}

	candidates := []string{base, base + "-" + userID.String()[:8]}
	for _, slug := range candidates {
		var exists bool
		if err := db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM agent_orgs WHERE slug = $1)`, slug).Scan(&exists); err != nil {
			return "", fmt.Errorf("check slug: %w", err)
		}
		if !exists {
			return slug, nil
		}
	}
	return "", fmt.Errorf("could not allocate unique slug for user %s", userID)
}
