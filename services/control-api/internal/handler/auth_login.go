package handler

import (
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/laji/agent-control/internal/auth"
)

const refreshCookieName = "nerve_refresh_token"

type loginEmailRequest struct {
	Email    string `json:"email"`
	Password string `json:"password"`
}

type loginPhoneRequest struct {
	PhoneE164 string `json:"phone_e164"`
	Code      string `json:"code"`
}

type loginResponse struct {
	AccessToken string `json:"access_token"`
	OrgID       string `json:"org_id"`
	OrgType     string `json:"org_type"`
	Status      string `json:"status"`
}

// LoginEmail handles POST /api/v1/auth/login.
func (h *AuthHandler) LoginEmail(w http.ResponseWriter, r *http.Request) {
	var req loginEmailRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	email, err := normalizeEmail(req.Email)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if req.Password == "" {
		writeError(w, http.StatusBadRequest, "password is required")
		return
	}

	ctx := r.Context()
	user, err := h.users.GetByEmail(ctx, email)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if user == nil || user.PasswordHash == nil || !auth.VerifyPassword(*user.PasswordHash, req.Password) {
		writeError(w, http.StatusUnauthorized, "invalid email or password")
		return
	}
	if user.Status != "active" {
		writeError(w, http.StatusForbidden, "account is not active")
		return
	}

	h.completeLogin(w, r, user.ID)
}

// LoginPhone handles POST /api/v1/auth/login/phone.
func (h *AuthHandler) LoginPhone(w http.ResponseWriter, r *http.Request) {
	var req loginPhoneRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	phone := req.PhoneE164
	if err := validatePhoneE164(phone); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	code := req.Code
	if code == "" {
		writeError(w, http.StatusBadRequest, "code is required")
		return
	}

	ctx := r.Context()
	user, err := h.users.GetByPhone(ctx, phone)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if user == nil {
		writeError(w, http.StatusUnauthorized, "invalid phone or code")
		return
	}
	if user.Status != "active" {
		writeError(w, http.StatusForbidden, "account is not active")
		return
	}

	if _, err := verifyStoredCode(ctx, h.codes, phone, "login", code); err != nil {
		writeError(w, http.StatusUnauthorized, "invalid phone or code")
		return
	}

	h.completeLogin(w, r, user.ID)
}

// Refresh handles POST /api/v1/auth/refresh using HttpOnly refresh cookie.
func (h *AuthHandler) Refresh(w http.ResponseWriter, r *http.Request) {
	cookie, err := r.Cookie(refreshCookieName)
	if err != nil || cookie.Value == "" {
		writeError(w, http.StatusUnauthorized, "refresh token required")
		return
	}

	userID, _, err := h.tokens.ParseRefresh(cookie.Value)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid refresh token")
		return
	}

	ctx := r.Context()
	tokenHash := auth.HashRefreshToken(cookie.Value)
	stored, err := h.refresh.GetActive(ctx, tokenHash)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if stored == nil {
		writeError(w, http.StatusUnauthorized, "refresh token revoked or expired")
		return
	}

	parsedID, err := uuid.Parse(userID)
	if err != nil || stored.UserID != parsedID {
		writeError(w, http.StatusUnauthorized, "invalid refresh token")
		return
	}

	user, err := h.users.GetByID(ctx, parsedID)
	if err != nil || user == nil {
		writeError(w, http.StatusUnauthorized, "invalid refresh token")
		return
	}
	if user.Status != "active" {
		writeError(w, http.StatusForbidden, "account is not active")
		return
	}

	if err := h.refresh.Revoke(ctx, tokenHash); err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	h.completeLogin(w, r, parsedID)
}

// Logout handles POST /api/v1/auth/logout — revokes refresh cookie session.
func (h *AuthHandler) Logout(w http.ResponseWriter, r *http.Request) {
	if cookie, err := r.Cookie(refreshCookieName); err == nil && cookie.Value != "" {
		tokenHash := auth.HashRefreshToken(cookie.Value)
		_ = h.refresh.Revoke(r.Context(), tokenHash)
	}
	clearRefreshCookie(w)
	writeJSON(w, http.StatusOK, map[string]string{"status": "logged_out"})
}

func (h *AuthHandler) completeLogin(w http.ResponseWriter, r *http.Request, userID uuid.UUID) {
	ctx := r.Context()

	membership, err := h.orgs.GetPrimaryMembership(ctx, userID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if membership == nil {
		writeError(w, http.StatusConflict, "user has no organization membership")
		return
	}

	user, err := h.users.GetByID(ctx, userID)
	if err != nil || user == nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	access, refresh, err := h.tokens.IssuePair(userID.String(), membership.OrgID.String(), membership.Role)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	expiresAt := time.Now().Add(h.tokens.RefreshTTL())
	if err := h.refresh.Create(ctx, userID, auth.HashRefreshToken(refresh), expiresAt); err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	_ = h.users.TouchLastLogin(ctx, userID)

	setRefreshCookie(w, refresh, expiresAt)

	writeJSON(w, http.StatusOK, loginResponse{
		AccessToken: access,
		OrgID:       membership.OrgID.String(),
		OrgType:     membership.OrgType,
		Status:      user.Status,
	})
}

func setRefreshCookie(w http.ResponseWriter, token string, expiresAt time.Time) {
	http.SetCookie(w, &http.Cookie{
		Name:     refreshCookieName,
		Value:    token,
		Path:     "/api/v1/auth",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Expires:  expiresAt,
	})
}

func clearRefreshCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     refreshCookieName,
		Value:    "",
		Path:     "/api/v1/auth",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   -1,
	})
}
