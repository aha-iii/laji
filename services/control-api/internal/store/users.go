package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const pendingTosVersion = "pending"

// PlaceholderEmailDomain suffix for phone-first users before email is set.
const PlaceholderEmailDomain = "@phone.pending.nerve"

// PlaceholderEmail returns the synthetic email for a phone-first pending user.
func PlaceholderEmail(id uuid.UUID) string {
	return id.String() + PlaceholderEmailDomain
}

// IsPlaceholderEmail reports whether email is the phone-first placeholder.
func IsPlaceholderEmail(email string) bool {
	return strings.HasSuffix(email, PlaceholderEmailDomain)
}

// User mirrors agent_users row fields used by the control API.
type User struct {
	ID                 uuid.UUID
	Email              string
	EmailVerifiedAt    *time.Time
	PhoneE164          *string
	PhoneVerifiedAt    *time.Time
	PasswordHash       *string
	Status             string
	DisplayName        *string
	Locale             string
	TosAcceptedVersion string
	CreatedAt          time.Time
	UpdatedAt          time.Time
	LastLoginAt        *time.Time
}

// UserStore persists agent_users via PostgreSQL.
type UserStore struct {
	pool *pgxpool.Pool
}

// NewUserStore returns a UserStore backed by pool.
func NewUserStore(pool *pgxpool.Pool) *UserStore {
	return &UserStore{pool: pool}
}

// CreatePendingEmail inserts a user awaiting email verification.
func (s *UserStore) CreatePendingEmail(ctx context.Context, email, hash, tosVersion string) (uuid.UUID, error) {
	const q = `
INSERT INTO agent_users (email, password_hash, status, tos_accepted_version)
VALUES ($1, $2, 'pending_email', $3)
RETURNING id`

	var id uuid.UUID
	if err := s.pool.QueryRow(ctx, q, email, hash, tosVersion).Scan(&id); err != nil {
		return uuid.Nil, fmt.Errorf("create pending email user: %w", err)
	}
	return id, nil
}

// CreatePendingPhone inserts a phone-first user awaiting SMS verification.
func (s *UserStore) CreatePendingPhone(ctx context.Context, phoneE164 string) (uuid.UUID, error) {
	id := uuid.New()
	email := PlaceholderEmail(id)
	const q = `
INSERT INTO agent_users (id, email, phone_e164, status, tos_accepted_version)
VALUES ($1, $2, $3, 'pending_phone', $4)
RETURNING id`

	var out uuid.UUID
	if err := s.pool.QueryRow(ctx, q, id, email, phoneE164, pendingTosVersion).Scan(&out); err != nil {
		return uuid.Nil, fmt.Errorf("create pending phone user: %w", err)
	}
	return out, nil
}

// GetByPhone loads a user by E.164 phone number.
func (s *UserStore) GetByPhone(ctx context.Context, phoneE164 string) (*User, error) {
	const q = `
SELECT id, email, email_verified_at, phone_e164, phone_verified_at,
       password_hash, status, display_name, locale, tos_accepted_version,
       created_at, updated_at, last_login_at
FROM agent_users
WHERE phone_e164 = $1`

	row := s.pool.QueryRow(ctx, q, phoneE164)
	user, err := scanUser(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("get user by phone: %w", err)
	}
	return user, nil
}

// GetByEmail loads a user by email address.
func (s *UserStore) GetByEmail(ctx context.Context, email string) (*User, error) {
	const q = `
SELECT id, email, email_verified_at, phone_e164, phone_verified_at,
       password_hash, status, display_name, locale, tos_accepted_version,
       created_at, updated_at, last_login_at
FROM agent_users
WHERE email = $1`

	row := s.pool.QueryRow(ctx, q, email)
	user, err := scanUser(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("get user by email: %w", err)
	}
	return user, nil
}

// MarkEmailVerified sets email_verified_at and moves status to pending_phone.
func (s *UserStore) MarkEmailVerified(ctx context.Context, id uuid.UUID) error {
	const q = `
UPDATE agent_users
SET email_verified_at = now(), status = 'pending_phone', updated_at = now()
WHERE id = $1 AND status = 'pending_email'`

	tag, err := s.pool.Exec(ctx, q, id)
	if err != nil {
		return fmt.Errorf("mark email verified: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return errors.New("user not found or not pending email verification")
	}
	return nil
}

// MarkPhoneVerifiedPendingEmail marks phone verified for path B; awaits email completion.
func (s *UserStore) MarkPhoneVerifiedPendingEmail(ctx context.Context, id uuid.UUID) error {
	const q = `
UPDATE agent_users
SET phone_verified_at = now(), status = 'pending_email', updated_at = now()
WHERE id = $1 AND status = 'pending_phone' AND phone_verified_at IS NULL`

	tag, err := s.pool.Exec(ctx, q, id)
	if err != nil {
		return fmt.Errorf("mark phone verified pending email: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return errors.New("user not found or not pending phone verification")
	}
	return nil
}

// CompletePhoneRegistration sets real email, password, and ToS for a phone-first user.
func (s *UserStore) CompletePhoneRegistration(ctx context.Context, id uuid.UUID, email, hash, tosVersion string) error {
	const q = `
UPDATE agent_users
SET email = $2,
    password_hash = $3,
    tos_accepted_version = $4,
    updated_at = now()
WHERE id = $1
  AND status = 'pending_email'
  AND phone_verified_at IS NOT NULL
  AND email_verified_at IS NULL
  AND email LIKE '%' || $5`

	tag, err := s.pool.Exec(ctx, q, id, email, hash, tosVersion, PlaceholderEmailDomain)
	if err != nil {
		return fmt.Errorf("complete phone registration: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return errors.New("user not found or not ready for email completion")
	}
	return nil
}

// ActivateFromEmailVerifyPathB marks email verified and activates a phone-first user.
func (s *UserStore) ActivateFromEmailVerifyPathB(ctx context.Context, id uuid.UUID, displayName string) error {
	const q = `
UPDATE agent_users
SET email_verified_at = now(),
    display_name = COALESCE(NULLIF($2, ''), display_name),
    status = 'active',
    updated_at = now()
WHERE id = $1
  AND status = 'pending_email'
  AND phone_verified_at IS NOT NULL
  AND email_verified_at IS NULL`

	tag, err := s.pool.Exec(ctx, q, id, displayName)
	if err != nil {
		return fmt.Errorf("activate from email verify path b: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return errors.New("user not found or not pending email verification")
	}
	return nil
}

// ActivateWithPhone sets phone, phone_verified_at, display_name, and status active.
func (s *UserStore) ActivateWithPhone(ctx context.Context, id uuid.UUID, phoneE164, displayName string) error {
	const q = `
UPDATE agent_users
SET phone_e164 = $2,
    phone_verified_at = now(),
    display_name = COALESCE(NULLIF($3, ''), display_name),
    status = 'active',
    updated_at = now()
WHERE id = $1 AND status = 'pending_phone'`

	tag, err := s.pool.Exec(ctx, q, id, phoneE164, displayName)
	if err != nil {
		return fmt.Errorf("activate with phone: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return errors.New("user not found or not pending phone verification")
	}
	return nil
}

// TouchLastLogin sets last_login_at to now for an active user.
func (s *UserStore) TouchLastLogin(ctx context.Context, id uuid.UUID) error {
	const q = `
UPDATE agent_users
SET last_login_at = now(), updated_at = now()
WHERE id = $1`

	if _, err := s.pool.Exec(ctx, q, id); err != nil {
		return fmt.Errorf("touch last login: %w", err)
	}
	return nil
}

// GetByID loads a user by primary key.
func (s *UserStore) GetByID(ctx context.Context, id uuid.UUID) (*User, error) {
	const q = `
SELECT id, email, email_verified_at, phone_e164, phone_verified_at,
       password_hash, status, display_name, locale, tos_accepted_version,
       created_at, updated_at, last_login_at
FROM agent_users
WHERE id = $1`

	row := s.pool.QueryRow(ctx, q, id)
	user, err := scanUser(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("get user by id: %w", err)
	}
	return user, nil
}

// UpdateDisplayName sets the user's display_name.
func (s *UserStore) UpdateDisplayName(ctx context.Context, id uuid.UUID, displayName string) error {
	const q = `
UPDATE agent_users
SET display_name = NULLIF($2, ''), updated_at = now()
WHERE id = $1`

	tag, err := s.pool.Exec(ctx, q, id, strings.TrimSpace(displayName))
	if err != nil {
		return fmt.Errorf("update display name: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return errors.New("user not found")
	}
	return nil
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanUser(row rowScanner) (*User, error) {
	var u User
	if err := row.Scan(
		&u.ID,
		&u.Email,
		&u.EmailVerifiedAt,
		&u.PhoneE164,
		&u.PhoneVerifiedAt,
		&u.PasswordHash,
		&u.Status,
		&u.DisplayName,
		&u.Locale,
		&u.TosAcceptedVersion,
		&u.CreatedAt,
		&u.UpdatedAt,
		&u.LastLoginAt,
	); err != nil {
		return nil, err
	}
	return &u, nil
}
