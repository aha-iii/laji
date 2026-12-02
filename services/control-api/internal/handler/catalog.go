package handler

import (
	"encoding/json"
	"net/http"

	"github.com/laji/agent-control/internal/store"
)

type catalogProfileItem struct {
	Profile       string `json:"profile"`
	Label         string `json:"label"`
	Enabled       bool   `json:"enabled"`
	SupportsTools bool   `json:"supports_tools"`
}

type catalogResponse struct {
	Profiles       []catalogProfileItem `json:"profiles"`
	DefaultProfile string               `json:"default_profile"`
	TaskRouting    bool                 `json:"task_routing"`
}

// CatalogHandler serves GET /api/v1/catalog.
type CatalogHandler struct {
	models ModelStore
}

// NewCatalogHandler returns a CatalogHandler.
func NewCatalogHandler(models ModelStore) *CatalogHandler {
	return &CatalogHandler{models: models}
}

// Get handles GET /api/v1/catalog (desensitized profile list for clients).
func (h *CatalogHandler) Get(w http.ResponseWriter, r *http.Request) {
	orgID, ok := orgUUIDFromContext(w, r)
	if !ok {
		return
	}

	profiles, err := h.models.ListByOrg(r.Context(), orgID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	writeJSON(w, http.StatusOK, buildCatalog(profiles))
}

func buildCatalog(profiles []store.ModelProfile) catalogResponse {
	items := make([]catalogProfileItem, 0, len(profiles))
	for _, p := range profiles {
		items = append(items, catalogProfileItem{
			Profile:       p.Name,
			Label:         p.Label,
			Enabled:       p.Enabled,
			SupportsTools: p.SupportsTools,
		})
	}
	defaultProfile, taskRouting := deriveRouting(profiles)
	return catalogResponse{
		Profiles:       items,
		DefaultProfile: defaultProfile,
		TaskRouting:    taskRouting,
	}
}

type routingConfig struct {
	Default          string                       `json:"default"`
	ByApprovalMode   map[string]string            `json:"by_approval_mode"`
	ByApprovalModeAlt map[string]string           `json:"byApprovalMode"`
}

func deriveRouting(profiles []store.ModelProfile) (defaultProfile string, taskRouting bool) {
	for _, p := range profiles {
		if len(p.RoutingJSON) == 0 {
			continue
		}
		var cfg routingConfig
		if err := json.Unmarshal(p.RoutingJSON, &cfg); err != nil {
			continue
		}
		if defaultProfile == "" && cfg.Default != "" {
			defaultProfile = cfg.Default
		}
		if hasTaskRouting(cfg) {
			taskRouting = true
		}
	}

	if defaultProfile == "" {
		for _, p := range profiles {
			if p.Enabled {
				defaultProfile = p.Name
				break
			}
		}
	}
	if defaultProfile == "" && len(profiles) > 0 {
		defaultProfile = profiles[0].Name
	}
	return defaultProfile, taskRouting
}

func hasTaskRouting(cfg routingConfig) bool {
	for _, m := range []map[string]string{cfg.ByApprovalMode, cfg.ByApprovalModeAlt} {
		for _, v := range m {
			if v != "" {
				return true
			}
		}
	}
	return false
}
