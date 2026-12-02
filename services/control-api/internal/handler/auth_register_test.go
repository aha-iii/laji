package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/laji/agent-control/internal/auth"
	"github.com/laji/agent-control/internal/notify"
	"github.com/laji/agent-control/internal/otp"
	"github.com/laji/agent-control/internal/store"
)

type captureEmail struct {
	lastCode  string
	lastEmail string
}

func (c *captureEmail) SendOTP(_ context.Context, email, code string) error {
	c.lastEmail = email
	c.lastCode = code
	return nil
}

type captureSMS struct {
	lastCode  string
	lastPhone string
}

func (c *captureSMS) SendOTP(_ context.Context, phone, code string) error {
	c.lastPhone = phone
	c.lastCode = code
	return nil
}

func validationAuthHandler() *AuthHandler {
	return NewAuthHandler(AuthHandlerDeps{
		Tokens: auth.NewTokenService(auth.TokenServiceConfig{
			AccessSecret:  "test-access-secret-min-32-chars!!",
			RefreshSecret: "test-refresh-secret-min-32-chars!",
			AccessTTL:     15 * time.Minute,
			RefreshTTL:    24 * time.Hour,
		}),
		Email: &captureEmail{},
		SMS:   &captureSMS{},
	})
}

func postJSON(t *testing.T, h http.Handler, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestRegisterPhone_Validation(t *testing.T) {
	h := validationAuthHandler()
	r := chi.NewRouter()
	r.Post("/register/phone", h.RegisterPhone)

	cases := []struct {
		name string
		body map[string]string
	}{
		{"missing phone", map[string]string{}},
		{"invalid phone", map[string]string{"phone_e164": "13800138000"}},
		{"bad format", map[string]string{"phone_e164": "+0123456"}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := postJSON(t, r, "/register/phone", tc.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400, body=%s", rec.Code, rec.Body.String())
			}
		})
	}
}

func TestRegisterPhoneComplete_Validation(t *testing.T) {
	h := validationAuthHandler()
	r := chi.NewRouter()
	r.Post("/register/phone/complete", h.RegisterPhoneComplete)

	cases := []struct {
		name string
		body map[string]string
	}{
		{"bad user_id", map[string]string{"user_id": "not-uuid", "email": "user@example.com", "password": "long-enough-password", "tos_version": "2026-09-04"}},
		{"bad email", map[string]string{"user_id": uuid.NewString(), "email": "not-an-email", "password": "long-enough-password", "tos_version": "2026-09-04"}},
		{"weak password", map[string]string{"user_id": uuid.NewString(), "email": "user@example.com", "password": "short", "tos_version": "2026-09-04"}},
		{"missing tos", map[string]string{"user_id": uuid.NewString(), "email": "user@example.com", "password": "long-enough-password"}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := postJSON(t, r, "/register/phone/complete", tc.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400, body=%s", rec.Code, rec.Body.String())
			}
		})
	}
}

func TestRegisterEmail_Validation(t *testing.T) {
	h := validationAuthHandler()
	r := chi.NewRouter()
	r.Post("/register/email", h.RegisterEmail)

	cases := []struct {
		name string
		body map[string]string
	}{
		{"bad email", map[string]string{"email": "not-an-email", "password": "long-enough-password", "tos_version": "2026-09-04"}},
		{"weak password", map[string]string{"email": "user@example.com", "password": "short", "tos_version": "2026-09-04"}},
		{"missing tos", map[string]string{"email": "user@example.com", "password": "long-enough-password"}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := postJSON(t, r, "/register/email", tc.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400, body=%s", rec.Code, rec.Body.String())
			}
		})
	}
}

func TestRegisterEmail_LogDriverExtractsOTP(t *testing.T) {
	var buf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&buf, nil))
	email := notify.NewLogEmail(logger)

	h := NewAuthHandler(AuthHandlerDeps{
		Email: email,
		SMS:   notify.NewLogSMS(logger),
		Tokens: auth.NewTokenService(auth.TokenServiceConfig{
			AccessSecret:  "test-access-secret-min-32-chars!!",
			RefreshSecret: "test-refresh-secret-min-32-chars!",
			AccessTTL:     15 * time.Minute,
			RefreshTTL:    24 * time.Hour,
		}),
	})

	// Without DB, register fails after validation — only test log driver wiring via direct send.
	if err := email.SendOTP(context.Background(), "user@example.com", "654321"); err != nil {
		t.Fatalf("SendOTP: %v", err)
	}
	if !strings.Contains(buf.String(), "654321") {
		t.Fatalf("log missing otp code: %s", buf.String())
	}
	_ = h
}

func TestRegisterEmail_Integration(t *testing.T) {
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

	emailCap := &captureEmail{}
	smsCap := &captureSMS{}
	h := NewAuthHandler(AuthHandlerDeps{
		Pool:   pool,
		Users:  store.NewUserStore(pool),
		Codes:  store.NewCodeStore(pool),
		Audit:  store.NewAuditStore(pool),
		Tokens: auth.NewTokenService(auth.TokenServiceConfig{
			AccessSecret:  "test-access-secret-min-32-chars!!",
			RefreshSecret: "test-refresh-secret-min-32-chars!",
			AccessTTL:     15 * time.Minute,
			RefreshTTL:    24 * time.Hour,
		}),
		Email: emailCap,
		SMS:   smsCap,
	})

	r := chi.NewRouter()
	r.Post("/register/email", h.RegisterEmail)
	r.Post("/verify/email", h.VerifyEmail)
	r.Post("/phone/send", h.SendPhoneOTP)
	r.Post("/verify/phone", h.VerifyPhone)

	email := "task5-" + uuid.NewString()[:8] + "@example.com"
	password := "secure-password-12"
	phone := "+8613800" + strings.ReplaceAll(uuid.NewString(), "-", "")[:6]

	rec := postJSON(t, r, "/register/email", map[string]string{
		"email": email, "password": password, "tos_version": "2026-09-04",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("register status = %d body=%s", rec.Code, rec.Body.String())
	}
	var regBody map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &regBody); err != nil {
		t.Fatalf("decode register: %v", err)
	}
	userID := regBody["user_id"]
	if emailCap.lastCode == "" {
		t.Fatal("email otp not captured")
	}

	rec = postJSON(t, r, "/verify/email", map[string]string{"user_id": userID, "code": emailCap.lastCode})
	if rec.Code != http.StatusOK {
		t.Fatalf("verify email status = %d body=%s", rec.Code, rec.Body.String())
	}

	rec = postJSON(t, r, "/phone/send", map[string]string{"user_id": userID, "phone_e164": phone})
	if rec.Code != http.StatusOK {
		t.Fatalf("phone send status = %d body=%s", rec.Code, rec.Body.String())
	}
	if smsCap.lastCode == "" {
		t.Fatal("sms otp not captured")
	}

	rec = postJSON(t, r, "/verify/phone", map[string]string{
		"user_id": userID, "phone_e164": phone, "code": smsCap.lastCode,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("verify phone status = %d body=%s", rec.Code, rec.Body.String())
	}

	var active map[string]any
	if err := json.NewDecoder(rec.Body).Decode(&active); err != nil {
		t.Fatalf("decode verify phone: %v", err)
	}
	if active["status"] != "active" || active["org_id"] == "" {
		t.Fatalf("unexpected active body: %#v", active)
	}
	if active["access_token"] == "" {
		t.Fatalf("missing tokens: %#v", active)
	}
}

func TestRegisterPhone_Integration(t *testing.T) {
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

	emailCap := &captureEmail{}
	smsCap := &captureSMS{}
	h := NewAuthHandler(AuthHandlerDeps{
		Pool:   pool,
		Users:  store.NewUserStore(pool),
		Codes:  store.NewCodeStore(pool),
		Audit:  store.NewAuditStore(pool),
		Tokens: auth.NewTokenService(auth.TokenServiceConfig{
			AccessSecret:  "test-access-secret-min-32-chars!!",
			RefreshSecret: "test-refresh-secret-min-32-chars!",
			AccessTTL:     15 * time.Minute,
			RefreshTTL:    24 * time.Hour,
		}),
		Email: emailCap,
		SMS:   smsCap,
	})

	r := chi.NewRouter()
	r.Post("/register/phone", h.RegisterPhone)
	r.Post("/verify/phone", h.VerifyPhone)
	r.Post("/register/phone/complete", h.RegisterPhoneComplete)
	r.Post("/verify/email", h.VerifyEmail)

	phone := "+8613811" + strings.ReplaceAll(uuid.NewString(), "-", "")[:6]
	email := "task6-" + uuid.NewString()[:8] + "@example.com"
	password := "secure-password-12"

	rec := postJSON(t, r, "/register/phone", map[string]string{"phone_e164": phone})
	if rec.Code != http.StatusCreated {
		t.Fatalf("register phone status = %d body=%s", rec.Code, rec.Body.String())
	}
	var regBody map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &regBody); err != nil {
		t.Fatalf("decode register phone: %v", err)
	}
	userID := regBody["user_id"]
	if smsCap.lastCode == "" {
		t.Fatal("sms otp not captured")
	}

	rec = postJSON(t, r, "/verify/phone", map[string]string{
		"user_id": userID, "phone_e164": phone, "code": smsCap.lastCode,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("verify phone status = %d body=%s", rec.Code, rec.Body.String())
	}
	var afterPhone map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &afterPhone); err != nil {
		t.Fatalf("decode verify phone: %v", err)
	}
	if afterPhone["status"] != "pending_email" {
		t.Fatalf("expected pending_email after phone verify, got %#v", afterPhone)
	}

	rec = postJSON(t, r, "/register/phone/complete", map[string]string{
		"user_id": userID, "email": email, "password": password, "tos_version": "2026-09-04",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("complete status = %d body=%s", rec.Code, rec.Body.String())
	}
	if emailCap.lastCode == "" {
		t.Fatal("email otp not captured")
	}

	rec = postJSON(t, r, "/verify/email", map[string]string{"user_id": userID, "code": emailCap.lastCode})
	if rec.Code != http.StatusOK {
		t.Fatalf("verify email status = %d body=%s", rec.Code, rec.Body.String())
	}

	var active map[string]any
	if err := json.NewDecoder(rec.Body).Decode(&active); err != nil {
		t.Fatalf("decode verify email: %v", err)
	}
	if active["status"] != "active" || active["org_id"] == "" {
		t.Fatalf("unexpected active body: %#v", active)
	}
	if active["access_token"] == "" {
		t.Fatalf("missing tokens: %#v", active)
	}
}

func TestValidatePassword(t *testing.T) {
	if err := validatePassword(strings.Repeat("a", 11)); err == nil {
		t.Fatal("expected weak password error")
	}
	if err := validatePassword(strings.Repeat("a", 12)); err != nil {
		t.Fatalf("valid password rejected: %v", err)
	}
}

func TestNormalizeEmail(t *testing.T) {
	addr, err := normalizeEmail(" User@Example.COM ")
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if addr != "user@example.com" {
		t.Fatalf("got %q", addr)
	}
}

func TestVerifyStoredCode(t *testing.T) {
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

	codes := store.NewCodeStore(pool)
	users := store.NewUserStore(pool)
	plain, err := otp.GenerateNumericOTP(6)
	if err != nil {
		t.Fatalf("otp: %v", err)
	}
	rec := otp.NewRecord(plain, otp.DefaultTTL)
	target := "code-test-" + uuid.NewString()[:8] + "@example.com"
	userID, err := users.CreatePendingEmail(ctx, target, "hash", "2026-09-04")
	if err != nil {
		t.Fatalf("create user: %v", err)
	}
	id, err := codes.Create(ctx, userID, "email", target, "register", rec.CodeHash, rec.ExpiresAt)
	if err != nil {
		t.Fatalf("create code: %v", err)
	}
	_, err = verifyStoredCode(ctx, codes, target, "register", plain)
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	got, err := codes.GetLatestActive(ctx, target, "register")
	if err != nil {
		t.Fatalf("get active: %v", err)
	}
	if got != nil {
		t.Fatalf("expected consumed code gone from active set, got %#v id=%s", got, id)
	}
}
