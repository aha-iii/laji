package handler

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/laji/agent-control/internal/middleware"
	"github.com/laji/agent-control/internal/store"
)

type syncPlanProfile struct {
	Name              string          `json:"name"`
	Label             string          `json:"label"`
	Provider          string          `json:"provider"`
	ModelID           string          `json:"model_id"`
	BaseURL           string          `json:"base_url"`
	SecretRef         string          `json:"secret_ref"`
	Enabled           bool            `json:"enabled"`
	RoutingJSON       json.RawMessage `json:"routing_json"`
	SupportsTools     bool            `json:"supports_tools"`
	SupportsReasoning bool            `json:"supports_reasoning"`
}

type syncPlanResponse struct {
	Version        int               `json:"version"`
	OrgID          string            `json:"org_id"`
	Profiles       []syncPlanProfile `json:"profiles"`
	DefaultProfile string            `json:"default_profile"`
	TaskRouting    bool              `json:"task_routing"`
}

// SyncPlanHandler serves GET /api/v1/sync-plan for daemon config pull.
type SyncPlanHandler struct {
	models ModelStore
}

// NewSyncPlanHandler returns a SyncPlanHandler.
func NewSyncPlanHandler(models ModelStore) *SyncPlanHandler {
	return &SyncPlanHandler{models: models}
}

// Get handles GET /api/v1/sync-plan with full org model config.
func (h *SyncPlanHandler) Get(w http.ResponseWriter, r *http.Request) {
	orgID, ok := syncPlanOrgID(w, r)
	if !ok {
		return
	}

	profiles, err := h.models.ListByOrg(r.Context(), orgID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	catalog := buildCatalog(profiles)
	full := make([]syncPlanProfile, 0, len(profiles))
	for _, p := range profiles {
		routing := p.RoutingJSON
		if len(routing) == 0 {
			routing = json.RawMessage(`{}`)
		}
		full = append(full, syncPlanProfile{
			Name:              p.Name,
			Label:             p.Label,
			Provider:          p.Provider,
			ModelID:           p.ModelID,
			BaseURL:           p.BaseURL,
			SecretRef:         p.SecretRef,
			Enabled:           p.Enabled,
			RoutingJSON:       routing,
			SupportsTools:     p.SupportsTools,
			SupportsReasoning: p.SupportsReasoning,
		})
	}

	writeJSON(w, http.StatusOK, syncPlanResponse{
		Version:        1,
		OrgID:          orgID.String(),
		Profiles:       full,
		DefaultProfile: catalog.DefaultProfile,
		TaskRouting:    catalog.TaskRouting,
	})
}

func syncPlanOrgID(w http.ResponseWriter, r *http.Request) (uuid.UUID, bool) {
	if orgIDStr, ok := middleware.OrgIDFromContext(r.Context()); ok && orgIDStr != "" {
		return parseOrgID(w, orgIDStr)
	}

	raw := strings.TrimSpace(r.Header.Get("X-Org-ID"))
	if raw == "" {
		raw = strings.TrimSpace(r.URL.Query().Get("org_id"))
	}
	if raw == "" {
		writeError(w, http.StatusBadRequest, "org_id is required for daemon sync")
		return uuid.Nil, false
	}
	return parseOrgID(w, raw)
}

func parseOrgID(w http.ResponseWriter, raw string) (uuid.UUID, bool) {
	orgID, err := uuid.Parse(raw)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid org_id")
		return uuid.Nil, false
	}
	return orgID, true
}

// BuildSyncPlan is exported for tests to validate full payload shape.
func BuildSyncPlan(orgID uuid.UUID, profiles []store.ModelProfile) syncPlanResponse {
	catalog := buildCatalog(profiles)
	full := make([]syncPlanProfile, 0, len(profiles))
	for _, p := range profiles {
		routing := p.RoutingJSON
		if len(routing) == 0 {
			routing = json.RawMessage(`{}`)
		}
		full = append(full, syncPlanProfile{
			Name:              p.Name,
			Label:             p.Label,
			Provider:          p.Provider,
			ModelID:           p.ModelID,
			BaseURL:           p.BaseURL,
			SecretRef:         p.SecretRef,
			Enabled:           p.Enabled,
			RoutingJSON:       routing,
			SupportsTools:     p.SupportsTools,
			SupportsReasoning: p.SupportsReasoning,
		})
	}
	return syncPlanResponse{
		Version:        1,
		OrgID:          orgID.String(),
		Profiles:       full,
		DefaultProfile: catalog.DefaultProfile,
		TaskRouting:    catalog.TaskRouting,
	}
}
