package middleware

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/laji/agent-control/internal/auth"
)

func TestRequireAuthOrDaemonToken_AcceptsDaemonToken(t *testing.T) {
	const daemonToken = "daemon-secret-token"
	called := false
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		w.WriteHeader(http.StatusOK)
	})

	tokens := auth.NewTokenService(auth.TokenServiceConfig{
		AccessSecret:  "test-access-secret-min-32-chars!!",
		RefreshSecret: "test-refresh-secret-min-32-chars!",
		AccessTTL:     15 * time.Minute,
		RefreshTTL:    24 * time.Hour,
	})

	r := chi.NewRouter()
	r.Use(RequireAuthOrDaemonToken(daemonToken, RequireAuth(tokens, nil)))
	r.Get("/", inner)

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Authorization", "Bearer "+daemonToken)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if !called {
		t.Fatal("handler not called for daemon token")
	}
}

func TestRequireAuthOrDaemonToken_RejectsMissingAuth(t *testing.T) {
	tokens := auth.NewTokenService(auth.TokenServiceConfig{
		AccessSecret:  "test-access-secret-min-32-chars!!",
		RefreshSecret: "test-refresh-secret-min-32-chars!",
		AccessTTL:     15 * time.Minute,
		RefreshTTL:    24 * time.Hour,
	})

	r := chi.NewRouter()
	r.Use(RequireAuthOrDaemonToken("daemon-secret", RequireAuth(tokens, nil)))
	r.Get("/", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
}
