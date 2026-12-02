// Package middleware provides HTTP middleware for control-api.
package middleware

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/laji/agent-control/internal/auth"
	"github.com/laji/agent-control/internal/store"
)

type ctxKey int

const (
	ctxUserID ctxKey = iota + 1
	ctxOrgID
	ctxOrgRole
)

// RequireAuth validates Bearer access tokens and attaches user/org context.
func RequireAuth(tokens *auth.TokenService, users *store.UserStore) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw := bearerToken(r)
			if raw == "" {
				writeAuthError(w, http.StatusUnauthorized, "authorization required")
				return
			}

			claims, err := tokens.ParseAccess(raw)
			if err != nil {
				writeAuthError(w, http.StatusUnauthorized, "invalid access token")
				return
			}

			userID, err := uuid.Parse(claims.Subject)
			if err != nil {
				writeAuthError(w, http.StatusUnauthorized, "invalid access token")
				return
			}

			user, err := users.GetByID(r.Context(), userID)
			if err != nil || user == nil {
				writeAuthError(w, http.StatusUnauthorized, "invalid access token")
				return
			}
			if user.Status != "active" {
				writeAuthError(w, http.StatusForbidden, "account is not active")
				return
			}

			ctx := r.Context()
			ctx = context.WithValue(ctx, ctxUserID, userID)
			ctx = context.WithValue(ctx, ctxOrgID, claims.OrgID)
			ctx = context.WithValue(ctx, ctxOrgRole, claims.OrgRole)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// UserIDFromContext returns the authenticated user ID.
func UserIDFromContext(ctx context.Context) (uuid.UUID, bool) {
	v, ok := ctx.Value(ctxUserID).(uuid.UUID)
	return v, ok
}

// OrgIDFromContext returns org_id from the access token claims.
func OrgIDFromContext(ctx context.Context) (string, bool) {
	v, ok := ctx.Value(ctxOrgID).(string)
	return v, ok
}

// OrgRoleFromContext returns org_role from the access token claims.
func OrgRoleFromContext(ctx context.Context) (string, bool) {
	v, ok := ctx.Value(ctxOrgRole).(string)
	return v, ok
}

// WithTestAuthContext attaches auth context for handler unit tests.
func WithTestAuthContext(ctx context.Context, userID uuid.UUID, orgID, role string) context.Context {
	ctx = context.WithValue(ctx, ctxUserID, userID)
	ctx = context.WithValue(ctx, ctxOrgID, orgID)
	ctx = context.WithValue(ctx, ctxOrgRole, role)
	return ctx
}

func bearerToken(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if h == "" {
		return ""
	}
	const prefix = "Bearer "
	if !strings.HasPrefix(h, prefix) {
		return ""
	}
	return strings.TrimSpace(h[len(prefix):])
}

func writeAuthError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(`{"error":` + quoteJSON(msg) + `}`))
}

func quoteJSON(s string) string {
	b := strings.Builder{}
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '\\', '"':
			b.WriteByte('\\')
			b.WriteRune(r)
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}
