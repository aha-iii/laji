package handler

import (
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/laji/agent-control/internal/middleware"
	"github.com/laji/agent-control/internal/store"
)

// OrgHandler serves organization settings routes for the Console.
type OrgHandler struct {
	orgs  *store.OrgStore
	users *store.UserStore
}

// NewOrgHandler returns an OrgHandler.
func NewOrgHandler(orgs *store.OrgStore, users *store.UserStore) *OrgHandler {
	return &OrgHandler{orgs: orgs, users: users}
}

type orgResponse struct {
	ID          string `json:"id"`
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	Type        string `json:"type"`
	OwnerUserID string `json:"owner_user_id"`
	MemberCount int    `json:"member_count"`
	CreatedAt   string `json:"created_at"`
}

type orgMemberResponse struct {
	UserID       string  `json:"user_id"`
	Email        string  `json:"email"`
	DisplayName  string  `json:"display_name,omitempty"`
	Role         string  `json:"role"`
	SeatAssigned bool    `json:"seat_assigned"`
	JoinedAt     *string `json:"joined_at,omitempty"`
}

type listMembersResponse struct {
	Members []orgMemberResponse `json:"members"`
}

type subscriptionResponse struct {
	Status            string  `json:"status"`
	PlanCode          string  `json:"plan_code"`
	PlanName          string  `json:"plan_name"`
	MaxSeats          int     `json:"max_seats"`
	MonthlyTokenQuota int64   `json:"monthly_token_quota"`
	CurrentPeriodEnd  *string `json:"current_period_end,omitempty"`
}

// GetCurrent handles GET /api/v1/orgs/current.
func (h *OrgHandler) GetCurrent(w http.ResponseWriter, r *http.Request) {
	orgID, ok := currentOrgUUID(w, r)
	if !ok {
		return
	}

	org, err := h.orgs.GetByID(r.Context(), orgID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if org == nil {
		writeError(w, http.StatusNotFound, "organization not found")
		return
	}

	count, err := h.orgs.CountMembers(r.Context(), orgID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	writeJSON(w, http.StatusOK, orgResponse{
		ID:          org.ID.String(),
		Slug:        org.Slug,
		Name:        org.Name,
		Type:        org.Type,
		OwnerUserID: org.OwnerUserID.String(),
		MemberCount: count,
		CreatedAt:   org.CreatedAt.UTC().Format(time.RFC3339),
	})
}

// ListMembers handles GET /api/v1/orgs/current/members.
func (h *OrgHandler) ListMembers(w http.ResponseWriter, r *http.Request) {
	orgID, ok := currentOrgUUID(w, r)
	if !ok {
		return
	}

	members, err := h.orgs.ListMembers(r.Context(), orgID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	resp := make([]orgMemberResponse, 0, len(members))
	for _, m := range members {
		item := orgMemberResponse{
			UserID:       m.UserID.String(),
			Email:        m.Email,
			Role:         m.Role,
			SeatAssigned: m.SeatAssigned,
		}
		if m.DisplayName != nil {
			item.DisplayName = *m.DisplayName
		}
		if m.JoinedAt != nil {
			s := m.JoinedAt.UTC().Format(time.RFC3339)
			item.JoinedAt = &s
		}
		resp = append(resp, item)
	}
	writeJSON(w, http.StatusOK, listMembersResponse{Members: resp})
}

// GetSubscription handles GET /api/v1/orgs/current/subscription.
func (h *OrgHandler) GetSubscription(w http.ResponseWriter, r *http.Request) {
	orgID, ok := currentOrgUUID(w, r)
	if !ok {
		return
	}

	sub, err := h.orgs.GetSubscription(r.Context(), orgID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if sub == nil {
		writeJSON(w, http.StatusOK, subscriptionResponse{
			Status:   "none",
			PlanCode: "free",
			PlanName: "Free",
			MaxSeats: 1,
		})
		return
	}

	resp := subscriptionResponse{
		Status:            sub.Status,
		PlanCode:          sub.PlanCode,
		PlanName:          sub.PlanName,
		MaxSeats:          sub.MaxSeats,
		MonthlyTokenQuota: sub.MonthlyTokenQuota,
	}
	if sub.CurrentPeriodEnd != nil {
		s := sub.CurrentPeriodEnd.UTC().Format(time.RFC3339)
		resp.CurrentPeriodEnd = &s
	}
	writeJSON(w, http.StatusOK, resp)
}

func currentOrgUUID(w http.ResponseWriter, r *http.Request) (uuid.UUID, bool) {
	orgIDStr, ok := middleware.OrgIDFromContext(r.Context())
	if !ok || orgIDStr == "" {
		writeError(w, http.StatusUnauthorized, "organization context required")
		return uuid.Nil, false
	}
	orgID, err := uuid.Parse(orgIDStr)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid organization context")
		return uuid.Nil, false
	}
	return orgID, true
}
