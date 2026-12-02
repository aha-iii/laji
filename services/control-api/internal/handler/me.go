package handler

import (
	"net/http"
	"strings"
	"time"

	"github.com/laji/agent-control/internal/middleware"
	"github.com/laji/agent-control/internal/store"
)

// MeHandler serves authenticated user profile routes.
type MeHandler struct {
	users *store.UserStore
	orgs  *store.OrgStore
}

// NewMeHandler returns a MeHandler.
func NewMeHandler(users *store.UserStore, orgs *store.OrgStore) *MeHandler {
	return &MeHandler{users: users, orgs: orgs}
}

type meResponse struct {
	ID              string  `json:"id"`
	Email           string  `json:"email"`
	DisplayName     string  `json:"display_name,omitempty"`
	Locale          string  `json:"locale"`
	Status          string  `json:"status"`
	OrgID           string  `json:"org_id"`
	OrgRole         string  `json:"org_role"`
	EmailVerified   bool    `json:"email_verified"`
	PhoneE164       *string `json:"phone_e164,omitempty"`
	PhoneVerified   bool    `json:"phone_verified"`
	LastLoginAt     *string `json:"last_login_at,omitempty"`
}

type patchMeRequest struct {
	DisplayName *string `json:"display_name"`
}

// Get handles GET /api/v1/auth/me.
func (h *MeHandler) Get(w http.ResponseWriter, r *http.Request) {
	userID, ok := middleware.UserIDFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "authorization required")
		return
	}
	orgID, _ := middleware.OrgIDFromContext(r.Context())
	orgRole, _ := middleware.OrgRoleFromContext(r.Context())

	user, err := h.users.GetByID(r.Context(), userID)
	if err != nil || user == nil {
		writeError(w, http.StatusUnauthorized, "invalid access token")
		return
	}

	writeJSON(w, http.StatusOK, toMeResponse(user, orgID, orgRole))
}

// Patch handles PATCH /api/v1/auth/me.
func (h *MeHandler) Patch(w http.ResponseWriter, r *http.Request) {
	userID, ok := middleware.UserIDFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "authorization required")
		return
	}
	orgID, _ := middleware.OrgIDFromContext(r.Context())
	orgRole, _ := middleware.OrgRoleFromContext(r.Context())

	var req patchMeRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.DisplayName == nil {
		writeError(w, http.StatusBadRequest, "no fields to update")
		return
	}

	if err := h.users.UpdateDisplayName(r.Context(), userID, *req.DisplayName); err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	user, err := h.users.GetByID(r.Context(), userID)
	if err != nil || user == nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	writeJSON(w, http.StatusOK, toMeResponse(user, orgID, orgRole))
}

func toMeResponse(user *store.User, orgID, orgRole string) meResponse {
	email := user.Email
	if store.IsPlaceholderEmail(email) {
		email = ""
	}
	resp := meResponse{
		ID:            user.ID.String(),
		Email:         email,
		Locale:        user.Locale,
		Status:        user.Status,
		OrgID:         orgID,
		OrgRole:       orgRole,
		EmailVerified: user.EmailVerifiedAt != nil,
		PhoneE164:     user.PhoneE164,
		PhoneVerified: user.PhoneVerifiedAt != nil,
	}
	if user.DisplayName != nil {
		resp.DisplayName = strings.TrimSpace(*user.DisplayName)
	}
	if user.LastLoginAt != nil {
		s := user.LastLoginAt.UTC().Format(time.RFC3339)
		resp.LastLoginAt = &s
	}
	return resp
}
