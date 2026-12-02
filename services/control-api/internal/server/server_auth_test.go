package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/laji/agent-control/internal/auth"
	"github.com/laji/agent-control/internal/middleware"
)

func TestProtectedModelsRequiresAuth(t *testing.T) {
	tokens := auth.NewTokenService(auth.TokenServiceConfig{
		AccessSecret:  "test-access-secret-min-32-chars!!",
		RefreshSecret: "test-refresh-secret-min-32-chars!",
		AccessTTL:     15 * time.Minute,
		RefreshTTL:    24 * time.Hour,
	})

	r := chi.NewRouter()
	r.Use(middleware.RequireAuth(tokens, nil))
	r.Handle("/api/v1/models/*", notImplemented())

	req := httptest.NewRequest(http.MethodGet, "/api/v1/models/", nil)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("without auth status = %d, want 401", rec.Code)
	}
}
