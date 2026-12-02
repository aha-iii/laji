package handler

import (
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/laji/agent-control/internal/otp"
	"github.com/laji/agent-control/internal/store"
	"github.com/laji/agent-control/internal/tenant"
)

type verifyEmailRequest struct {
	UserID string `json:"user_id"`
	Code   string `json:"code"`
}

type verifyEmailResponse struct {
	Status       string             `json:"status"`
	OrgID        string             `json:"org_id,omitempty"`
	AccessToken  string             `json:"access_token,omitempty"`
	RefreshToken string             `json:"refresh_token,omitempty"`
	Tokens       *tokenPairResponse `json:"tokens,omitempty"`
}

// VerifyEmail handles POST /api/v1/auth/verify/email.
func (h *AuthHandler) VerifyEmail(w http.ResponseWriter, r *http.Request) {
	var req verifyEmailRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	userID, err := uuid.Parse(strings.TrimSpace(req.UserID))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid user_id")
		return
	}
	code := strings.TrimSpace(req.Code)
	if code == "" {
		writeError(w, http.StatusBadRequest, "code is required")
		return
	}

	ctx := r.Context()
	user, err := h.users.GetByID(ctx, userID)
	if err != nil || user == nil {
		writeError(w, http.StatusNotFound, "user not found")
		return
	}
	if user.Status != "pending_email" {
		writeError(w, http.StatusConflict, "user is not pending email verification")
		return
	}

	if _, err := verifyStoredCode(ctx, h.codes, user.Email, "register", code); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	// Path B: phone already verified — email OTP completes registration.
	if user.PhoneVerifiedAt != nil {
		displayName := displayNameFromEmail(user.Email)
		if err := h.users.ActivateFromEmailVerifyPathB(ctx, userID, displayName); err != nil {
			writeError(w, http.StatusInternalServerError, "internal error")
			return
		}

		orgID, err := tenant.BootstrapPersonalOrg(ctx, h.pool, userID, displayName)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "internal error")
			return
		}

		access, refresh, err := h.tokens.IssuePair(userID.String(), orgID.String(), "owner")
		if err != nil {
			writeError(w, http.StatusInternalServerError, "internal error")
			return
		}

		ip := clientIP(r)
		h.recordRegistrationAudits(ctx, orgID, userID, ip,
			"register.phone",
			"verify.phone",
			"register.phone.complete",
			"verify.email",
		)

		writeJSON(w, http.StatusOK, verifyEmailResponse{
			Status:       "active",
			OrgID:        orgID.String(),
			AccessToken:  access,
			RefreshToken: refresh,
			Tokens: &tokenPairResponse{
				Access:  access,
				Refresh: refresh,
			},
		})
		return
	}

	if err := h.users.MarkEmailVerified(ctx, userID); err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	writeJSON(w, http.StatusOK, verifyEmailResponse{Status: "pending_phone"})
}

type sendPhoneRequest struct {
	UserID    string `json:"user_id"`
	PhoneE164 string `json:"phone_e164"`
}

type sendPhoneResponse struct {
	Status string `json:"status"`
}

// SendPhoneOTP handles POST /api/v1/auth/phone/send.
func (h *AuthHandler) SendPhoneOTP(w http.ResponseWriter, r *http.Request) {
	var req sendPhoneRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	userID, err := uuid.Parse(strings.TrimSpace(req.UserID))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid user_id")
		return
	}
	phone := strings.TrimSpace(req.PhoneE164)
	if err := validatePhoneE164(phone); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	ctx := r.Context()
	user, err := h.users.GetByID(ctx, userID)
	if err != nil || user == nil {
		writeError(w, http.StatusNotFound, "user not found")
		return
	}
	if user.Status != "pending_phone" {
		writeError(w, http.StatusConflict, "user is not pending phone verification")
		return
	}

	if err := h.smsLimiter.Allow(phone, otpNow()); err != nil {
		writeError(w, http.StatusTooManyRequests, err.Error())
		return
	}

	plain, err := otp.GenerateNumericOTP(otpDigits)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	rec := otp.NewRecord(plain, otp.DefaultTTL)
	if _, err := h.codes.Create(ctx, userID, "sms", phone, "register", rec.CodeHash, rec.ExpiresAt); err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if err := h.sms.SendOTP(ctx, phone, plain); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to send verification sms")
		return
	}

	writeJSON(w, http.StatusOK, sendPhoneResponse{Status: "pending_phone"})
}

type verifyPhoneRequest struct {
	UserID    string `json:"user_id"`
	PhoneE164 string `json:"phone_e164"`
	Code      string `json:"code"`
}

type tokenPairResponse struct {
	Access  string `json:"access_token"`
	Refresh string `json:"refresh_token"`
}

type verifyPhoneResponse struct {
	Status       string             `json:"status"`
	OrgID        string             `json:"org_id"`
	AccessToken  string             `json:"access_token"`
	RefreshToken string             `json:"refresh_token"`
	Tokens       *tokenPairResponse `json:"tokens,omitempty"`
}

// VerifyPhone handles POST /api/v1/auth/verify/phone.
func (h *AuthHandler) VerifyPhone(w http.ResponseWriter, r *http.Request) {
	var req verifyPhoneRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	userID, err := uuid.Parse(strings.TrimSpace(req.UserID))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid user_id")
		return
	}
	phone := strings.TrimSpace(req.PhoneE164)
	if err := validatePhoneE164(phone); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	code := strings.TrimSpace(req.Code)
	if code == "" {
		writeError(w, http.StatusBadRequest, "code is required")
		return
	}

	ctx := r.Context()
	user, err := h.users.GetByID(ctx, userID)
	if err != nil || user == nil {
		writeError(w, http.StatusNotFound, "user not found")
		return
	}
	if user.Status != "pending_phone" {
		writeError(w, http.StatusConflict, "user is not pending phone verification")
		return
	}
	if user.PhoneE164 != nil && *user.PhoneE164 != phone {
		writeError(w, http.StatusBadRequest, "phone_e164 does not match registered phone")
		return
	}

	if _, err := verifyStoredCode(ctx, h.codes, phone, "register", code); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	// Path B: phone-first registration — phone verified, email still required.
	if user.EmailVerifiedAt == nil && store.IsPlaceholderEmail(user.Email) {
		if err := h.users.MarkPhoneVerifiedPendingEmail(ctx, userID); err != nil {
			writeError(w, http.StatusInternalServerError, "internal error")
			return
		}
		writeJSON(w, http.StatusOK, verifyPhoneResponse{Status: "pending_email"})
		return
	}

	displayName := displayNameFromEmail(user.Email)
	if err := h.users.ActivateWithPhone(ctx, userID, phone, displayName); err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	orgID, err := tenant.BootstrapPersonalOrg(ctx, h.pool, userID, displayName)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	access, refresh, err := h.tokens.IssuePair(userID.String(), orgID.String(), "owner")
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	ip := clientIP(r)
	h.recordRegistrationAudits(ctx, orgID, userID, ip,
		"register.email",
		"verify.email",
		"verify.phone",
	)

	writeJSON(w, http.StatusOK, verifyPhoneResponse{
		Status:       "active",
		OrgID:        orgID.String(),
		AccessToken:  access,
		RefreshToken: refresh,
		Tokens: &tokenPairResponse{
			Access:  access,
			Refresh: refresh,
		},
	})
}

type resendEmailRequest struct {
	UserID string `json:"user_id"`
}

type resendEmailResponse struct {
	Status string `json:"status"`
}

// ResendEmailOTP handles POST /api/v1/auth/verify/email/resend.
func (h *AuthHandler) ResendEmailOTP(w http.ResponseWriter, r *http.Request) {
	var req resendEmailRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	userID, err := uuid.Parse(strings.TrimSpace(req.UserID))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid user_id")
		return
	}

	ctx := r.Context()
	user, err := h.users.GetByID(ctx, userID)
	if err != nil || user == nil {
		writeError(w, http.StatusNotFound, "user not found")
		return
	}
	if user.Status != "pending_email" {
		writeError(w, http.StatusConflict, "user is not pending email verification")
		return
	}

	if err := h.issueAndSendEmailOTP(ctx, userID, user.Email); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to send verification email")
		return
	}

	writeJSON(w, http.StatusOK, resendEmailResponse{Status: "pending_email"})
}

func otpNow() time.Time {
	return time.Now()
}
