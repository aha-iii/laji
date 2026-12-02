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

// VerificationCode mirrors agent_verification_codes row fields used by auth handlers.
type VerificationCode struct {
	ID           uuid.UUID
	UserID       uuid.UUID
	Channel      string
	Target       string
	Purpose      string
	CodeHash     string
	ExpiresAt    time.Time
	ConsumedAt   *time.Time
	AttemptCount int
	CreatedAt    time.Time
}

// CodeStore persists agent_verification_codes via PostgreSQL.
type CodeStore struct {
	pool *pgxpool.Pool
}

// NewCodeStore returns a CodeStore backed by pool.
func NewCodeStore(pool *pgxpool.Pool) *CodeStore {
	return &CodeStore{pool: pool}
}

// Create inserts a hashed OTP for target/purpose.
func (s *CodeStore) Create(ctx context.Context, userID uuid.UUID, channel, target, purpose, codeHash string, expiresAt time.Time) (uuid.UUID, error) {
	const q = `
INSERT INTO agent_verification_codes (user_id, channel, target, purpose, code_hash, expires_at)
VALUES ($1, $2, $3, $4, $5, $6)
RETURNING id`

	var id uuid.UUID
	if err := s.pool.QueryRow(ctx, q, userID, channel, target, purpose, codeHash, expiresAt).Scan(&id); err != nil {
		return uuid.Nil, fmt.Errorf("create verification code: %w", err)
	}
	return id, nil
}

// GetLatestActive returns the newest unconsumed, unexpired code for target+purpose.
func (s *CodeStore) GetLatestActive(ctx context.Context, target, purpose string) (*VerificationCode, error) {
	const q = `
SELECT id, user_id, channel, target, purpose, code_hash, expires_at, consumed_at, attempt_count, created_at
FROM agent_verification_codes
WHERE target = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now()
ORDER BY created_at DESC
LIMIT 1`

	row := s.pool.QueryRow(ctx, q, target, purpose)
	code, err := scanVerificationCode(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("get latest active code: %w", err)
	}
	return code, nil
}

// MarkConsumed sets consumed_at on the code row.
func (s *CodeStore) MarkConsumed(ctx context.Context, id uuid.UUID) error {
	const q = `
UPDATE agent_verification_codes
SET consumed_at = now()
WHERE id = $1 AND consumed_at IS NULL`

	tag, err := s.pool.Exec(ctx, q, id)
	if err != nil {
		return fmt.Errorf("mark code consumed: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return errors.New("verification code not found or already consumed")
	}
	return nil
}

// IncrementAttempt bumps attempt_count for rate-limit / lockout tracking.
func (s *CodeStore) IncrementAttempt(ctx context.Context, id uuid.UUID) error {
	const q = `
UPDATE agent_verification_codes
SET attempt_count = attempt_count + 1
WHERE id = $1`

	if _, err := s.pool.Exec(ctx, q, id); err != nil {
		return fmt.Errorf("increment code attempt: %w", err)
	}
	return nil
}

func scanVerificationCode(row rowScanner) (*VerificationCode, error) {
	var c VerificationCode
	if err := row.Scan(
		&c.ID,
		&c.UserID,
		&c.Channel,
		&c.Target,
		&c.Purpose,
		&c.CodeHash,
		&c.ExpiresAt,
		&c.ConsumedAt,
		&c.AttemptCount,
		&c.CreatedAt,
	); err != nil {
		return nil, err
	}
	return &c, nil
}
