package handler

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/mail"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/laji/agent-control/internal/auth"
	"github.com/laji/agent-control/internal/notify"
	"github.com/laji/agent-control/internal/otp"
	"github.com/laji/agent-control/internal/store"
)

const (
	minPasswordLen = 12
	otpDigits      = 6
)

var phoneE164Pattern = regexp.MustCompile(`^\+[1-9]\d{6,14}$`)

// AuthHandler serves registration and verification endpoints.
type AuthHandler struct {
	pool       *pgxpool.Pool
	users      *store.UserStore
	codes      *store.CodeStore
	audit      *store.AuditStore
	tokens     *auth.TokenService
	refresh    *store.RefreshTokenStore
	orgs       *store.OrgStore
	email      notify.EmailProvider
	sms        notify.SMSProvider
	smsLimiter *notify.SMSRateLimiter
}

// AuthHandlerDeps bundles AuthHandler dependencies.
type AuthHandlerDeps struct {
	Pool       *pgxpool.Pool
	Users      *store.UserStore
	Codes      *store.CodeStore
	Audit      *store.AuditStore
	Tokens     *auth.TokenService
	Refresh    *store.RefreshTokenStore
	Orgs       *store.OrgStore
	Email      notify.EmailProvider
	SMS        notify.SMSProvider
	SMSLimiter *notify.SMSRateLimiter
}

// NewAuthHandler returns an AuthHandler from deps.
func NewAuthHandler(deps AuthHandlerDeps) *AuthHandler {
	limiter := deps.SMSLimiter
	if limiter == nil {
		limiter = notify.NewSMSRateLimiter()
	}
	return &AuthHandler{
		pool:       deps.Pool,
		users:      deps.Users,
		codes:      deps.Codes,
		audit:      deps.Audit,
		tokens:     deps.Tokens,
		refresh:    deps.Refresh,
		orgs:       deps.Orgs,
		email:      deps.Email,
		sms:        deps.SMS,
		smsLimiter: limiter,
	}
}

type registerEmailRequest struct {
	Email      string `json:"email"`
	Password   string `json:"password"`
	TosVersion string `json:"tos_version"`
}

type registerEmailResponse struct {
	UserID string `json:"user_id"`
	Status string `json:"status"`
}

type registerPhoneRequest struct {
	PhoneE164 string `json:"phone_e164"`
}

type registerPhoneResponse struct {
	UserID string `json:"user_id"`
	Status string `json:"status"`
}

type registerPhoneCompleteRequest struct {
	UserID     string `json:"user_id"`
	Email      string `json:"email"`
	Password   string `json:"password"`
	TosVersion string `json:"tos_version"`
}

type registerPhoneCompleteResponse struct {
	Status string `json:"status"`
}

// RegisterEmail handles POST /api/v1/auth/register/email.
func (h *AuthHandler) RegisterEmail(w http.ResponseWriter, r *http.Request) {
	var req registerEmailRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	email, err := normalizeEmail(req.Email)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := validatePassword(req.Password); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if strings.TrimSpace(req.TosVersion) == "" {
		writeError(w, http.StatusBadRequest, "tos_version is required")
		return
	}

	ctx := r.Context()
	existing, err := h.users.GetByEmail(ctx, email)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if existing != nil {
		writeError(w, http.StatusConflict, "email already registered")
		return
	}

	hash, err := auth.HashPassword(req.Password)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	userID, err := h.users.CreatePendingEmail(ctx, email, hash, req.TosVersion)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	if err := h.issueAndSendEmailOTP(ctx, userID, email); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to send verification email")
		return
	}

	writeJSON(w, http.StatusCreated, registerEmailResponse{
		UserID: userID.String(),
		Status: "pending_email",
	})
}

// RegisterPhone handles POST /api/v1/auth/register/phone (path B step 1).
func (h *AuthHandler) RegisterPhone(w http.ResponseWriter, r *http.Request) {
	var req registerPhoneRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	phone := strings.TrimSpace(req.PhoneE164)
	if err := validatePhoneE164(phone); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	ctx := r.Context()
	existing, err := h.users.GetByPhone(ctx, phone)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if existing != nil {
		writeError(w, http.StatusConflict, "phone already registered")
		return
	}

	if err := h.smsLimiter.Allow(phone, otpNow()); err != nil {
		writeError(w, http.StatusTooManyRequests, err.Error())
		return
	}

	userID, err := h.users.CreatePendingPhone(ctx, phone)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	if err := h.issueAndSendSMSOTP(ctx, userID, phone); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to send verification sms")
		return
	}

	writeJSON(w, http.StatusCreated, registerPhoneResponse{
		UserID: userID.String(),
		Status: "pending_phone",
	})
}

// RegisterPhoneComplete handles POST /api/v1/auth/register/phone/complete (path B step 2).
func (h *AuthHandler) RegisterPhoneComplete(w http.ResponseWriter, r *http.Request) {
	var req registerPhoneCompleteRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	userID, err := uuid.Parse(strings.TrimSpace(req.UserID))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid user_id")
		return
	}
	email, err := normalizeEmail(req.Email)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := validatePassword(req.Password); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if strings.TrimSpace(req.TosVersion) == "" {
		writeError(w, http.StatusBadRequest, "tos_version is required")
		return
	}

	ctx := r.Context()
	user, err := h.users.GetByID(ctx, userID)
	if err != nil || user == nil {
		writeError(w, http.StatusNotFound, "user not found")
		return
	}
	if user.Status != "pending_email" || user.PhoneVerifiedAt == nil || !store.IsPlaceholderEmail(user.Email) {
		writeError(w, http.StatusConflict, "user is not ready for email completion")
		return
	}

	existing, err := h.users.GetByEmail(ctx, email)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if existing != nil {
		writeError(w, http.StatusConflict, "email already registered")
		return
	}

	hash, err := auth.HashPassword(req.Password)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	if err := h.users.CompletePhoneRegistration(ctx, userID, email, hash, req.TosVersion); err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	if err := h.issueAndSendEmailOTP(ctx, userID, email); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to send verification email")
		return
	}

	writeJSON(w, http.StatusOK, registerPhoneCompleteResponse{Status: "pending_email"})
}

func (h *AuthHandler) issueAndSendSMSOTP(ctx context.Context, userID uuid.UUID, phone string) error {
	plain, err := otp.GenerateNumericOTP(otpDigits)
	if err != nil {
		return err
	}
	rec := otp.NewRecord(plain, otp.DefaultTTL)
	if _, err := h.codes.Create(ctx, userID, "sms", phone, "register", rec.CodeHash, rec.ExpiresAt); err != nil {
		return err
	}
	return h.sms.SendOTP(ctx, phone, plain)
}

func (h *AuthHandler) issueAndSendEmailOTP(ctx context.Context, userID uuid.UUID, email string) error {
	plain, err := otp.GenerateNumericOTP(otpDigits)
	if err != nil {
		return err
	}
	rec := otp.NewRecord(plain, otp.DefaultTTL)
	if _, err := h.codes.Create(ctx, userID, "email", email, "register", rec.CodeHash, rec.ExpiresAt); err != nil {
		return err
	}
	return h.email.SendOTP(ctx, email, plain)
}

func normalizeEmail(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", errors.New("email is required")
	}
	addr, err := mail.ParseAddress(raw)
	if err != nil {
		return "", errors.New("invalid email format")
	}
	return strings.ToLower(addr.Address), nil
}

func validatePassword(password string) error {
	if len(password) < minPasswordLen {
		return fmt.Errorf("password must be at least %d characters", minPasswordLen)
	}
	return nil
}

func displayNameFromEmail(email string) string {
	if at := strings.Index(email, "@"); at > 0 {
		return email[:at]
	}
	return email
}

func validatePhoneE164(phone string) error {
	phone = strings.TrimSpace(phone)
	if !phoneE164Pattern.MatchString(phone) {
		return errors.New("phone_e164 must be E.164 format")
	}
	return nil
}

func (h *AuthHandler) recordRegistrationAudits(ctx context.Context, orgID, userID uuid.UUID, ip string, actions ...string) {
	if h.audit == nil {
		return
	}
	for _, action := range actions {
		_ = h.audit.Insert(ctx, orgID, userID, action, "user", userID.String(), nil, ip)
	}
}

func verifyStoredCode(ctx context.Context, codes *store.CodeStore, target, purpose, plain string) (*store.VerificationCode, error) {
	rec, err := codes.GetLatestActive(ctx, target, purpose)
	if err != nil {
		return nil, err
	}
	if rec == nil {
		return nil, errors.New("verification code not found or expired")
	}
	if time.Now().After(rec.ExpiresAt) {
		return nil, errors.New("verification code expired")
	}
	if rec.ConsumedAt != nil {
		return nil, errors.New("verification code already used")
	}
	if !otp.VerifyOTP(rec.CodeHash, plain) {
		_ = codes.IncrementAttempt(ctx, rec.ID)
		return nil, errors.New("invalid verification code")
	}
	if err := codes.MarkConsumed(ctx, rec.ID); err != nil {
		return nil, err
	}
	return rec, nil
}
