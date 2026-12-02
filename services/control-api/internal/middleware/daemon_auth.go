package middleware

import (
	"net/http"
	"strings"
)

// RequireAuthOrDaemonToken accepts a user JWT (via RequireAuth) or a static daemon token.
// Daemon callers must supply org scope via X-Org-ID or ?org_id= when using the daemon token.
func RequireAuthOrDaemonToken(daemonToken string, userAuth func(http.Handler) http.Handler) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		userChain := userAuth(next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if daemonToken != "" && bearerToken(r) == daemonToken {
				next.ServeHTTP(w, r)
				return
			}
			userChain.ServeHTTP(w, r)
		})
	}
}

// DaemonTokenFromHeader returns the bearer token when Authorization uses Bearer scheme.
func DaemonTokenFromHeader(r *http.Request) string {
	return strings.TrimSpace(bearerToken(r))
}
