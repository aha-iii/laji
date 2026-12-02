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

// RefreshToken mirrors agent_refresh_tokens row fields.
type RefreshToken struct {
	ID        uuid.UUID
	UserID    uuid.UUID
	TokenHash string
	ExpiresAt time.Time
	RevokedAt *time.Time
	CreatedAt time.Time
}

// RefreshTokenStore persists revocable refresh sessions.
type RefreshTokenStore struct {
	pool *pgxpool.Pool
}

// NewRefreshTokenStore returns a RefreshTokenStore backed by pool.
func NewRefreshTokenStore(pool *pgxpool.Pool) *RefreshTokenStore {
	return &RefreshTokenStore{pool: pool}
}

// Create inserts a hashed refresh token for userID.
func (s *RefreshTokenStore) Create(ctx context.Context, userID uuid.UUID, tokenHash string, expiresAt time.Time) error {
	const q = `
INSERT INTO agent_refresh_tokens (user_id, token_hash, expires_at)
VALUES ($1, $2, $3)`

	if _, err := s.pool.Exec(ctx, q, userID, tokenHash, expiresAt); err != nil {
		return fmt.Errorf("create refresh token: %w", err)
	}
	return nil
}

// GetActive loads a non-revoked refresh token by hash.
func (s *RefreshTokenStore) GetActive(ctx context.Context, tokenHash string) (*RefreshToken, error) {
	const q = `
SELECT id, user_id, token_hash, expires_at, revoked_at, created_at
FROM agent_refresh_tokens
WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`

	row := s.pool.QueryRow(ctx, q, tokenHash)
	var t RefreshToken
	if err := row.Scan(&t.ID, &t.UserID, &t.TokenHash, &t.ExpiresAt, &t.RevokedAt, &t.CreatedAt); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("get active refresh token: %w", err)
	}
	return &t, nil
}

// Revoke marks a refresh token revoked by hash.
func (s *RefreshTokenStore) Revoke(ctx context.Context, tokenHash string) error {
	const q = `
UPDATE agent_refresh_tokens
SET revoked_at = now()
WHERE token_hash = $1 AND revoked_at IS NULL`

	if _, err := s.pool.Exec(ctx, q, tokenHash); err != nil {
		return fmt.Errorf("revoke refresh token: %w", err)
	}
	return nil
}
