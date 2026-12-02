package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/laji/agent-control/internal/middleware"
	"github.com/laji/agent-control/internal/store"
)

var modelNamePattern = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,63}$`)

// ModelStore lists and mutates org-scoped model profiles.
type ModelStore interface {
	ListByOrg(ctx context.Context, orgID uuid.UUID) ([]store.ModelProfile, error)
	GetByName(ctx context.Context, orgID uuid.UUID, name string) (*store.ModelProfile, error)
	Create(ctx context.Context, in store.ModelProfileCreate) (*store.ModelProfile, error)
	Update(ctx context.Context, orgID uuid.UUID, name string, patch store.ModelProfilePatch) (*store.ModelProfile, error)
}

// ModelHandler serves /api/v1/models routes.
type ModelHandler struct {
	models ModelStore
	audit  *store.AuditStore
	probe  ModelProber
}

// ModelHandlerDeps bundles ModelHandler dependencies.
type ModelHandlerDeps struct {
	Models ModelStore
	Audit  *store.AuditStore
	Probe  ModelProber
}

// NewModelHandler returns a ModelHandler from deps.
func NewModelHandler(deps ModelHandlerDeps) *ModelHandler {
	prober := deps.Probe
	if prober == nil {
		prober = DefaultModelProber{}
	}
	return &ModelHandler{
		models: deps.Models,
		audit:  deps.Audit,
		probe:  prober,
	}
}

type modelProfileResponse struct {
	Name              string          `json:"name"`
	Label             string          `json:"label"`
	Provider          string          `json:"provider"`
	ModelID           string          `json:"model_id"`
	BaseURL           string          `json:"base_url,omitempty"`
	SecretRef         string          `json:"secret_ref,omitempty"`
	Enabled           bool            `json:"enabled"`
	RoutingJSON       json.RawMessage `json:"routing_json,omitempty"`
	SupportsTools     bool            `json:"supports_tools"`
	SupportsReasoning bool            `json:"supports_reasoning"`
	CreatedAt         time.Time       `json:"created_at"`
	UpdatedAt         time.Time       `json:"updated_at"`
}

type createModelRequest struct {
	Name              string          `json:"name"`
	Label             string          `json:"label"`
	Provider          string          `json:"provider"`
	ModelID           string          `json:"model_id"`
	BaseURL           string          `json:"base_url"`
	SecretRef         string          `json:"secret_ref"`
	Enabled           *bool           `json:"enabled"`
	RoutingJSON       json.RawMessage `json:"routing_json"`
	SupportsTools     *bool           `json:"supports_tools"`
	SupportsReasoning *bool           `json:"supports_reasoning"`
}

type patchModelRequest struct {
	Label       *string          `json:"label"`
	BaseURL     *string          `json:"base_url"`
	SecretRef   *string          `json:"secret_ref"`
	Enabled     *bool            `json:"enabled"`
	RoutingJSON *json.RawMessage `json:"routing_json"`
}

type listModelsResponse struct {
	Profiles []modelProfileResponse `json:"profiles"`
}

// List handles GET /api/v1/models.
func (h *ModelHandler) List(w http.ResponseWriter, r *http.Request) {
	orgID, ok := orgUUIDFromContext(w, r)
	if !ok {
		return
	}

	profiles, err := h.models.ListByOrg(r.Context(), orgID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	role, _ := middleware.OrgRoleFromContext(r.Context())
	resp := make([]modelProfileResponse, 0, len(profiles))
	for _, p := range profiles {
		resp = append(resp, toModelResponse(p, role))
	}
	writeJSON(w, http.StatusOK, listModelsResponse{Profiles: resp})
}

// Create handles POST /api/v1/models.
func (h *ModelHandler) Create(w http.ResponseWriter, r *http.Request) {
	if !requireAdminWrite(w, r) {
		return
	}
	orgID, ok := orgUUIDFromContext(w, r)
	if !ok {
		return
	}

	var req createModelRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	name := strings.TrimSpace(req.Name)
	if !modelNamePattern.MatchString(name) {
		writeError(w, http.StatusBadRequest, "invalid profile name")
		return
	}
	label := strings.TrimSpace(req.Label)
	if label == "" {
		writeError(w, http.StatusBadRequest, "label is required")
		return
	}
	provider := strings.TrimSpace(req.Provider)
	if provider == "" {
		writeError(w, http.StatusBadRequest, "provider is required")
		return
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID == "" {
		writeError(w, http.StatusBadRequest, "model_id is required")
		return
	}

	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	supportsTools := true
	if req.SupportsTools != nil {
		supportsTools = *req.SupportsTools
	}
	supportsReasoning := false
	if req.SupportsReasoning != nil {
		supportsReasoning = *req.SupportsReasoning
	}

	created, err := h.models.Create(r.Context(), store.ModelProfileCreate{
		OrgID:             orgID,
		Name:              name,
		Label:             label,
		Provider:          provider,
		ModelID:           modelID,
		BaseURL:           strings.TrimSpace(req.BaseURL),
		SecretRef:         strings.TrimSpace(req.SecretRef),
		Enabled:           enabled,
		RoutingJSON:       req.RoutingJSON,
		SupportsTools:     supportsTools,
		SupportsReasoning: supportsReasoning,
	})
	if err != nil {
		if strings.Contains(err.Error(), "duplicate key") || strings.Contains(err.Error(), "unique constraint") {
			writeError(w, http.StatusConflict, "profile name already exists")
			return
		}
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}

	h.auditModel(r, orgID, "model.create", created.Name)
	role, _ := middleware.OrgRoleFromContext(r.Context())
	writeJSON(w, http.StatusCreated, toModelResponse(*created, role))
}

// Patch handles PATCH /api/v1/models/{name}.
func (h *ModelHandler) Patch(w http.ResponseWriter, r *http.Request) {
	if !requireAdminWrite(w, r) {
		return
	}
	orgID, ok := orgUUIDFromContext(w, r)
	if !ok {
		return
	}

	name := chi.URLParam(r, "name")
	if name == "" {
		writeError(w, http.StatusBadRequest, "name is required")
		return
	}

	var req patchModelRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.Label == nil && req.BaseURL == nil && req.SecretRef == nil && req.Enabled == nil && req.RoutingJSON == nil {
		writeError(w, http.StatusBadRequest, "no fields to update")
		return
	}

	patch := store.ModelProfilePatch{
		Label:     req.Label,
		BaseURL:   req.BaseURL,
		SecretRef: req.SecretRef,
		Enabled:   req.Enabled,
	}
	if req.RoutingJSON != nil {
		patch.HasRouting = true
		patch.RoutingJSON = *req.RoutingJSON
	}

	updated, err := h.models.Update(r.Context(), orgID, name, patch)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if updated == nil {
		writeError(w, http.StatusNotFound, "profile not found")
		return
	}

	h.auditModel(r, orgID, "model.update", name)
	role, _ := middleware.OrgRoleFromContext(r.Context())
	writeJSON(w, http.StatusOK, toModelResponse(*updated, role))
}

type probeResponse struct {
	OK       bool   `json:"ok"`
	Status   int    `json:"status,omitempty"`
	Message  string `json:"message,omitempty"`
	Endpoint string `json:"endpoint,omitempty"`
}

// Probe handles POST /api/v1/models/{name}/probe.
func (h *ModelHandler) Probe(w http.ResponseWriter, r *http.Request) {
	if !requireAdminWrite(w, r) {
		return
	}
	orgID, ok := orgUUIDFromContext(w, r)
	if !ok {
		return
	}

	name := chi.URLParam(r, "name")
	profile, err := h.models.GetByName(r.Context(), orgID, name)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal error")
		return
	}
	if profile == nil {
		writeError(w, http.StatusNotFound, "profile not found")
		return
	}

	result := h.probe.Probe(r.Context(), profile.BaseURL, profile.SecretRef)
	h.auditModel(r, orgID, "model.probe", name)
	writeJSON(w, http.StatusOK, probeResponse{
		OK:       result.OK,
		Status:   result.HTTPStatus,
		Message:  result.Message,
		Endpoint: result.Endpoint,
	})
}

// ModelProber performs server-side connectivity checks.
type ModelProber interface {
	Probe(ctx context.Context, baseURL, secretRef string) ProbeResult
}

// ProbeResult is the outcome of a model endpoint probe.
type ProbeResult struct {
	OK         bool
	HTTPStatus int
	Message    string
	Endpoint   string
}

// DefaultModelProber probes OpenAI-compatible /models endpoints.
type DefaultModelProber struct {
	Client *http.Client
	Getenv func(string) string
}

func (p DefaultModelProber) client() *http.Client {
	if p.Client != nil {
		return p.Client
	}
	return &http.Client{Timeout: 10 * time.Second}
}

func (p DefaultModelProber) getenv(key string) string {
	if p.Getenv != nil {
		return p.Getenv(key)
	}
	return os.Getenv(key)
}

// Probe GETs {base_url}/models with the secret_ref API key.
func (p DefaultModelProber) Probe(ctx context.Context, baseURL, secretRef string) ProbeResult {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		return ProbeResult{Message: "base_url is required"}
	}
	key := strings.TrimSpace(secretRef)
	if key == "" {
		return ProbeResult{Message: "secret_ref is required"}
	}
	apiKey := p.getenv(key)
	if apiKey == "" {
		return ProbeResult{Message: fmt.Sprintf("environment variable %q is not set", key)}
	}

	endpoint := base + "/models"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return ProbeResult{Endpoint: endpoint, Message: "failed to build probe request"}
	}
	req.Header.Set("Authorization", "Bearer "+apiKey)

	resp, err := p.client().Do(req)
	if err != nil {
		return ProbeResult{Endpoint: endpoint, Message: err.Error()}
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)

	ok := resp.StatusCode >= 200 && resp.StatusCode < 300
	msg := http.StatusText(resp.StatusCode)
	if !ok {
		msg = fmt.Sprintf("upstream returned %d", resp.StatusCode)
	}
	return ProbeResult{
		OK:         ok,
		HTTPStatus: resp.StatusCode,
		Message:    msg,
		Endpoint:   endpoint,
	}
}

func toModelResponse(p store.ModelProfile, role string) modelProfileResponse {
	resp := modelProfileResponse{
		Name:              p.Name,
		Label:             p.Label,
		Provider:          p.Provider,
		ModelID:           p.ModelID,
		Enabled:           p.Enabled,
		RoutingJSON:       p.RoutingJSON,
		SupportsTools:     p.SupportsTools,
		SupportsReasoning: p.SupportsReasoning,
		CreatedAt:         p.CreatedAt,
		UpdatedAt:         p.UpdatedAt,
	}
	if role == "owner" || role == "admin" {
		resp.BaseURL = p.BaseURL
		resp.SecretRef = p.SecretRef
	}
	return resp
}

func requireAdminWrite(w http.ResponseWriter, r *http.Request) bool {
	role, ok := middleware.OrgRoleFromContext(r.Context())
	if !ok || (role != "owner" && role != "admin") {
		writeError(w, http.StatusForbidden, "admin access required")
		return false
	}
	return true
}

func orgUUIDFromContext(w http.ResponseWriter, r *http.Request) (uuid.UUID, bool) {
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

func (h *ModelHandler) auditModel(r *http.Request, orgID uuid.UUID, action, resourceID string) {
	if h.audit == nil {
		return
	}
	userID, ok := middleware.UserIDFromContext(r.Context())
	if !ok {
		return
	}
	_ = h.audit.Insert(r.Context(), orgID, userID, action, "model_profile", resourceID, nil, clientIP(r))
}
