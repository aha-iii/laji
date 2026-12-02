package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// OrgStore reads agent_orgs and agent_plans for bootstrap flows.
type OrgStore struct {
	pool *pgxpool.Pool
}

// NewOrgStore returns an OrgStore backed by pool.
func NewOrgStore(pool *pgxpool.Pool) *OrgStore {
	return &OrgStore{pool: pool}
}

// FreePlanID returns the UUID for the seeded free plan.
func (s *OrgStore) FreePlanID(ctx context.Context) (uuid.UUID, error) {
	const q = `SELECT id FROM agent_plans WHERE code = 'free' LIMIT 1`

	var id uuid.UUID
	if err := s.pool.QueryRow(ctx, q).Scan(&id); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return uuid.Nil, errors.New("free plan not seeded")
		}
		return uuid.Nil, fmt.Errorf("get free plan id: %w", err)
	}
	return id, nil
}

// OrgMembership holds a user's org context for login/session.
type OrgMembership struct {
	OrgID   uuid.UUID
	OrgType string
	Role    string
}

// Org mirrors agent_orgs fields exposed to Console.
type Org struct {
	ID          uuid.UUID
	Slug        string
	Name        string
	Type        string
	PlanID      *uuid.UUID
	OwnerUserID uuid.UUID
	CreatedAt   time.Time
}

// OrgMember is a row in agent_org_members joined with user profile fields.
type OrgMember struct {
	UserID       uuid.UUID
	Email        string
	DisplayName  *string
	Role         string
	SeatAssigned bool
	JoinedAt     *time.Time
}

// SubscriptionView combines subscription status with plan metadata.
type SubscriptionView struct {
	Status           string
	PlanCode         string
	PlanName         string
	MaxSeats         int
	MonthlyTokenQuota int64
	CurrentPeriodEnd *time.Time
}

// GetPrimaryMembership returns the preferred org for session bootstrap (personal first).
func (s *OrgStore) GetPrimaryMembership(ctx context.Context, userID uuid.UUID) (*OrgMembership, error) {
	const q = `
SELECT o.id, o.type, m.role
FROM agent_org_members m
JOIN agent_orgs o ON o.id = m.org_id
WHERE m.user_id = $1
ORDER BY CASE WHEN o.type = 'personal' THEN 0 ELSE 1 END, m.joined_at ASC NULLS LAST
LIMIT 1`

	var m OrgMembership
	if err := s.pool.QueryRow(ctx, q, userID).Scan(&m.OrgID, &m.OrgType, &m.Role); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("get primary membership: %w", err)
	}
	return &m, nil
}

// SlugExists reports whether slug is already taken.
func (s *OrgStore) SlugExists(ctx context.Context, slug string) (bool, error) {
	const q = `SELECT EXISTS(SELECT 1 FROM agent_orgs WHERE slug = $1)`

	var exists bool
	if err := s.pool.QueryRow(ctx, q, slug).Scan(&exists); err != nil {
		return false, fmt.Errorf("check org slug: %w", err)
	}
	return exists, nil
}

// GetByID loads an organization by primary key.
func (s *OrgStore) GetByID(ctx context.Context, id uuid.UUID) (*Org, error) {
	const q = `
SELECT id, slug, name, type, plan_id, owner_user_id, created_at
FROM agent_orgs
WHERE id = $1`

	var o Org
	if err := s.pool.QueryRow(ctx, q, id).Scan(
		&o.ID, &o.Slug, &o.Name, &o.Type, &o.PlanID, &o.OwnerUserID, &o.CreatedAt,
	); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("get org by id: %w", err)
	}
	return &o, nil
}

// ListMembers returns org members with basic user profile fields.
func (s *OrgStore) ListMembers(ctx context.Context, orgID uuid.UUID) ([]OrgMember, error) {
	const q = `
SELECT u.id, u.email, u.display_name, m.role, m.seat_assigned, m.joined_at
FROM agent_org_members m
JOIN agent_users u ON u.id = m.user_id
WHERE m.org_id = $1
ORDER BY
  CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'billing' THEN 2 ELSE 3 END,
  m.joined_at ASC NULLS LAST,
  u.email ASC`

	rows, err := s.pool.Query(ctx, q, orgID)
	if err != nil {
		return nil, fmt.Errorf("list org members: %w", err)
	}
	defer rows.Close()

	out := make([]OrgMember, 0)
	for rows.Next() {
		var m OrgMember
		if err := rows.Scan(&m.UserID, &m.Email, &m.DisplayName, &m.Role, &m.SeatAssigned, &m.JoinedAt); err != nil {
			return nil, fmt.Errorf("scan org member: %w", err)
		}
		if IsPlaceholderEmail(m.Email) {
			m.Email = ""
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list org members rows: %w", err)
	}
	return out, nil
}

// GetSubscription loads active/trialing subscription with plan metadata for an org.
func (s *OrgStore) GetSubscription(ctx context.Context, orgID uuid.UUID) (*SubscriptionView, error) {
	const q = `
SELECT s.status, p.code, p.name, p.max_seats, p.monthly_token_quota, s.current_period_end
FROM agent_subscriptions s
JOIN agent_plans p ON p.id = s.plan_id
WHERE s.org_id = $1
ORDER BY s.created_at DESC
LIMIT 1`

	var v SubscriptionView
	if err := s.pool.QueryRow(ctx, q, orgID).Scan(
		&v.Status, &v.PlanCode, &v.PlanName, &v.MaxSeats, &v.MonthlyTokenQuota, &v.CurrentPeriodEnd,
	); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("get subscription: %w", err)
	}
	return &v, nil
}

// CountMembers returns member count for an org.
func (s *OrgStore) CountMembers(ctx context.Context, orgID uuid.UUID) (int, error) {
	const q = `SELECT COUNT(*) FROM agent_org_members WHERE org_id = $1`
	var n int
	if err := s.pool.QueryRow(ctx, q, orgID).Scan(&n); err != nil {
		return 0, fmt.Errorf("count org members: %w", err)
	}
	return n, nil
}
