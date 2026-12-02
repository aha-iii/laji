package handler

import (
	"bytes"
	"context"
	"encoding/json"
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
	"github.com/laji/agent-control/internal/otp"
	"github.com/laji/agent-control/internal/store"
	"github.com/laji/agent-control/internal/tenant"
)

func loginAuthHandler(t *testing.T, pool *pgxpool.Pool) *AuthHandler {
	t.Helper()
	return NewAuthHandler(AuthHandlerDeps{
		Pool:    pool,
		Users:   store.NewUserStore(pool),
		Codes:   store.NewCodeStore(pool),
		Audit:   store.NewAuditStore(pool),
		Tokens: auth.NewTokenService(auth.TokenServiceConfig{
			AccessSecret:  "test-access-secret-min-32-chars!!",
			RefreshSecret: "test-refresh-secret-min-32-chars!",
			AccessTTL:     15 * time.Minute,
			RefreshTTL:    24 * time.Hour,
		}),
		Refresh: store.NewRefreshTokenStore(pool),
		Orgs:    store.NewOrgStore(pool),
		Email:   &captureEmail{},
		SMS:     &captureSMS{},
	})
}

func seedActiveEmailUser(t *testing.T, pool *pgxpool.Pool, email, password, phone string) uuid.UUID {
	t.Helper()
	ctx := context.Background()
	users := store.NewUserStore(pool)
	hash, err := auth.HashPassword(password)
	if err != nil {
		t.Fatalf("hash: %v", err)
	}
	userID, err := users.CreatePendingEmail(ctx, email, hash, "2026-09-04")
	if err != nil {
		t.Fatalf("create user: %v", err)
	}
	if err := users.MarkEmailVerified(ctx, userID); err != nil {
		t.Fatalf("mark email verified: %v", err)
	}
	if err := users.ActivateWithPhone(ctx, userID, phone, "Login User"); err != nil {
		t.Fatalf("activate: %v", err)
	}
	if _, err := tenant.BootstrapPersonalOrg(ctx, pool, userID, "Login User"); err != nil {
		t.Fatalf("bootstrap org: %v", err)
	}
	return userID
}

func TestLoginEmail_WrongPassword(t *testing.T) {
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

	h := loginAuthHandler(t, pool)
	r := chi.NewRouter()
	r.Post("/login", h.LoginEmail)

	email := "login-wrong-" + uuid.NewString()[:8] + "@example.com"
	phone := "+8613900" + strings.ReplaceAll(uuid.NewString(), "-", "")[:6]
	seedActiveEmailUser(t, pool, email, "secure-password-12", phone)

	rec := postJSON(t, r, "/login", map[string]string{
		"email": email, "password": "wrong-password-99",
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401, body=%s", rec.Code, rec.Body.String())
	}
}

func TestLoginEmail_InactiveUser403(t *testing.T) {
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

	h := loginAuthHandler(t, pool)
	r := chi.NewRouter()
	r.Post("/login", h.LoginEmail)

	email := "login-inactive-" + uuid.NewString()[:8] + "@example.com"
	password := "secure-password-12"
	hash, err := auth.HashPassword(password)
	if err != nil {
		t.Fatalf("hash: %v", err)
	}
	if _, err := store.NewUserStore(pool).CreatePendingEmail(ctx, email, hash, "2026-09-04"); err != nil {
		t.Fatalf("create pending user: %v", err)
	}

	rec := postJSON(t, r, "/login", map[string]string{
		"email": email, "password": password,
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403, body=%s", rec.Code, rec.Body.String())
	}
}

func TestLoginEmail_Integration(t *testing.T) {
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

	h := loginAuthHandler(t, pool)
	r := chi.NewRouter()
	r.Post("/login", h.LoginEmail)
	r.Post("/refresh", h.Refresh)
	r.Post("/logout", h.Logout)

	email := "login-ok-" + uuid.NewString()[:8] + "@example.com"
	password := "secure-password-12"
	phone := "+8613911" + strings.ReplaceAll(uuid.NewString(), "-", "")[:6]
	seedActiveEmailUser(t, pool, email, password, phone)

	rec := postJSON(t, r, "/login", map[string]string{
		"email": email, "password": password,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("login status = %d body=%s", rec.Code, rec.Body.String())
	}

	var body map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode login: %v", err)
	}
	if body["access_token"] == "" || body["org_id"] == "" || body["status"] != "active" {
		t.Fatalf("unexpected login body: %#v", body)
	}

	cookies := rec.Result().Cookies()
	var refreshCookie *http.Cookie
	for _, c := range cookies {
		if c.Name == refreshCookieName {
			refreshCookie = c
			break
		}
	}
	if refreshCookie == nil || refreshCookie.Value == "" {
		t.Fatal("missing refresh HttpOnly cookie")
	}
	if !refreshCookie.HttpOnly {
		t.Fatal("refresh cookie must be HttpOnly")
	}

	req := httptest.NewRequest(http.MethodPost, "/refresh", nil)
	for _, c := range cookies {
		req.AddCookie(c)
	}
	rec2 := httptest.NewRecorder()
	r.ServeHTTP(rec2, req)
	if rec2.Code != http.StatusOK {
		t.Fatalf("refresh status = %d body=%s", rec2.Code, rec2.Body.String())
	}

	req = httptest.NewRequest(http.MethodPost, "/logout", bytes.NewReader(nil))
	for _, c := range rec2.Result().Cookies() {
		req.AddCookie(c)
	}
	rec3 := httptest.NewRecorder()
	r.ServeHTTP(rec3, req)
	if rec3.Code != http.StatusOK {
		t.Fatalf("logout status = %d body=%s", rec3.Code, rec3.Body.String())
	}
}

func TestLoginPhone_Integration(t *testing.T) {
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

	h := loginAuthHandler(t, pool)
	r := chi.NewRouter()
	r.Post("/login/phone", h.LoginPhone)

	phone := "+8613922" + strings.ReplaceAll(uuid.NewString(), "-", "")[:6]
	email := "login-phone-" + uuid.NewString()[:8] + "@example.com"
	password := "secure-password-12"
	seedActiveEmailUser(t, pool, email, password, phone)

	plain, err := otp.GenerateNumericOTP(6)
	if err != nil {
		t.Fatalf("otp: %v", err)
	}
	rec := otp.NewRecord(plain, otp.DefaultTTL)
	user, err := store.NewUserStore(pool).GetByPhone(ctx, phone)
	if err != nil || user == nil {
		t.Fatalf("get user by phone: %v", err)
	}
	if _, err := store.NewCodeStore(pool).Create(ctx, user.ID, "sms", phone, "login", rec.CodeHash, rec.ExpiresAt); err != nil {
		t.Fatalf("create login code: %v", err)
	}

	resp := postJSON(t, r, "/login/phone", map[string]string{
		"phone_e164": phone, "code": plain,
	})
	if resp.Code != http.StatusOK {
		t.Fatalf("login phone status = %d body=%s", resp.Code, resp.Body.String())
	}
}
