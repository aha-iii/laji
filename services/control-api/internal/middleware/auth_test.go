package middleware

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/laji/agent-control/internal/auth"
)

func TestRequireAuth_RejectsMissingBearer(t *testing.T) {
	tokens := auth.NewTokenService(auth.TokenServiceConfig{
		AccessSecret:  "test-access-secret-min-32-chars!!",
		RefreshSecret: "test-refresh-secret-min-32-chars!",
		AccessTTL:     15 * time.Minute,
		RefreshTTL:    24 * time.Hour,
	})

	r := chi.NewRouter()
	r.Use(RequireAuth(tokens, nil))
	r.Get("/protected", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	req := httptest.NewRequest(http.MethodGet, "/protected", nil)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
}
