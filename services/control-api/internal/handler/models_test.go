package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/laji/agent-control/internal/middleware"
	"github.com/laji/agent-control/internal/store"
)

type mockModelStore struct {
	profiles map[string]store.ModelProfile
}

func newMockModelStore(orgID uuid.UUID) *mockModelStore {
	return &mockModelStore{
		profiles: map[string]store.ModelProfile{
			"deepseek-chat": {
				ID:            uuid.New(),
				OrgID:         orgID,
				Name:          "deepseek-chat",
				Label:         "DeepSeek Chat",
				Provider:      "openai_compatible",
				ModelID:       "deepseek-chat",
				BaseURL:       "https://api.deepseek.com/v1",
				SecretRef:     "DEEPSEEK_API_KEY",
				Enabled:       true,
				RoutingJSON:   json.RawMessage(`{"default":"deepseek-chat","by_approval_mode":{"auto":"deepseek-chat"}}`),
				SupportsTools: true,
				CreatedAt:     time.Now(),
				UpdatedAt:     time.Now(),
			},
		},
	}
}

func (m *mockModelStore) ListByOrg(_ context.Context, orgID uuid.UUID) ([]store.ModelProfile, error) {
	out := make([]store.ModelProfile, 0, len(m.profiles))
	for _, p := range m.profiles {
		if p.OrgID == orgID {
			out = append(out, p)
		}
	}
	return out, nil
}

func (m *mockModelStore) GetByName(_ context.Context, orgID uuid.UUID, name string) (*store.ModelProfile, error) {
	p, ok := m.profiles[name]
	if !ok || p.OrgID != orgID {
		return nil, nil
	}
	return &p, nil
}

func (m *mockModelStore) Create(_ context.Context, in store.ModelProfileCreate) (*store.ModelProfile, error) {
	if _, exists := m.profiles[in.Name]; exists {
		return nil, errDuplicateProfile
	}
	now := time.Now()
	p := store.ModelProfile{
		ID:                uuid.New(),
		OrgID:             in.OrgID,
		Name:              in.Name,
		Label:             in.Label,
		Provider:          in.Provider,
		ModelID:           in.ModelID,
		BaseURL:           in.BaseURL,
		SecretRef:         in.SecretRef,
		Enabled:           in.Enabled,
		RoutingJSON:       in.RoutingJSON,
		SupportsTools:     in.SupportsTools,
		SupportsReasoning: in.SupportsReasoning,
		CreatedAt:         now,
		UpdatedAt:         now,
	}
	m.profiles[in.Name] = p
	return &p, nil
}

func (m *mockModelStore) Update(_ context.Context, orgID uuid.UUID, name string, patch store.ModelProfilePatch) (*store.ModelProfile, error) {
	p, ok := m.profiles[name]
	if !ok || p.OrgID != orgID {
		return nil, nil
	}
	if patch.Label != nil {
		p.Label = *patch.Label
	}
	if patch.BaseURL != nil {
		p.BaseURL = *patch.BaseURL
	}
	if patch.SecretRef != nil {
		p.SecretRef = *patch.SecretRef
	}
	if patch.Enabled != nil {
		p.Enabled = *patch.Enabled
	}
	if patch.HasRouting {
		p.RoutingJSON = patch.RoutingJSON
	}
	p.UpdatedAt = time.Now()
	m.profiles[name] = p
	return &p, nil
}

type duplicateProfileError struct{}

func (duplicateProfileError) Error() string { return "duplicate key value violates unique constraint" }

var errDuplicateProfile = duplicateProfileError{}

func withOrgContext(orgID uuid.UUID, role string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := middleware.WithTestAuthContext(r.Context(), uuid.New(), orgID.String(), role)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

func TestModelHandler_ListAdminMasksSecretsForMember(t *testing.T) {
	orgID := uuid.New()
	ms := newMockModelStore(orgID)
	h := NewModelHandler(ModelHandlerDeps{Models: ms})

	r := chi.NewRouter()
	r.Use(withOrgContext(orgID, "member"))
	r.Get("/models", h.List)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/models", nil)
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}

	var resp listModelsResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(resp.Profiles) != 1 {
		t.Fatalf("profiles len = %d, want 1", len(resp.Profiles))
	}
	if resp.Profiles[0].BaseURL != "" || resp.Profiles[0].SecretRef != "" {
		t.Fatalf("member should not see base_url/secret_ref: %+v", resp.Profiles[0])
	}
}

func TestModelHandler_CreateRequiresAdmin(t *testing.T) {
	orgID := uuid.New()
	ms := newMockModelStore(orgID)
	h := NewModelHandler(ModelHandlerDeps{Models: ms})

	r := chi.NewRouter()
	r.Use(withOrgContext(orgID, "member"))
	r.Post("/models", h.Create)

	rec := postJSON(t, r, "/models", map[string]string{
		"name": "gpt", "label": "GPT", "provider": "openai_compatible", "model_id": "gpt-4o-mini",
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("member create status = %d, want 403", rec.Code)
	}
}

func TestModelHandler_CreateAndPatch(t *testing.T) {
	orgID := uuid.New()
	ms := newMockModelStore(orgID)
	h := NewModelHandler(ModelHandlerDeps{Models: ms})

	r := chi.NewRouter()
	r.Use(withOrgContext(orgID, "admin"))
	r.Post("/models", h.Create)
	r.Patch("/models/{name}", h.Patch)

	rec := postJSON(t, r, "/models", map[string]any{
		"name":       "gpt-mini",
		"label":      "GPT Mini",
		"provider":   "openai_compatible",
		"model_id":   "gpt-4o-mini",
		"base_url":   "https://api.openai.com/v1",
		"secret_ref": "OPENAI_API_KEY",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create status = %d, body=%s", rec.Code, rec.Body.String())
	}

	label := "GPT Mini Updated"
	patchBody, _ := json.Marshal(map[string]any{"label": label, "enabled": false})
	req := httptest.NewRequest(http.MethodPatch, "/models/gpt-mini", bytes.NewReader(patchBody))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("patch status = %d, body=%s", rec.Code, rec.Body.String())
	}

	var updated modelProfileResponse
	if err := json.NewDecoder(rec.Body).Decode(&updated); err != nil {
		t.Fatalf("decode patch: %v", err)
	}
	if updated.Label != label || updated.Enabled {
		t.Fatalf("patch result = %+v", updated)
	}
}

func TestCatalogHandler_Desensitized(t *testing.T) {
	orgID := uuid.New()
	ms := newMockModelStore(orgID)
	h := NewCatalogHandler(ms)

	r := chi.NewRouter()
	r.Use(withOrgContext(orgID, "member"))
	r.Get("/catalog", h.Get)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/catalog", nil)
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}

	var resp catalogResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.DefaultProfile != "deepseek-chat" || !resp.TaskRouting {
		t.Fatalf("routing = %+v", resp)
	}
	if len(resp.Profiles) != 1 {
		t.Fatalf("profiles len = %d", len(resp.Profiles))
	}
	raw, _ := json.Marshal(resp)
	if bytes.Contains(raw, []byte("base_url")) || bytes.Contains(raw, []byte("secret")) {
		t.Fatalf("catalog leaked sensitive fields: %s", raw)
	}
}

func TestSyncPlanHandler_FullProfiles(t *testing.T) {
	orgID := uuid.New()
	ms := newMockModelStore(orgID)
	h := NewSyncPlanHandler(ms)

	r := chi.NewRouter()
	r.Use(withOrgContext(orgID, "admin"))
	r.Get("/sync-plan", h.Get)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/sync-plan", nil)
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}

	var resp syncPlanResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Version != 1 || resp.OrgID != orgID.String() {
		t.Fatalf("header = %+v", resp)
	}
	if len(resp.Profiles) != 1 || resp.Profiles[0].BaseURL == "" || resp.Profiles[0].SecretRef == "" {
		t.Fatalf("sync plan missing full profile: %+v", resp.Profiles)
	}
}

func TestDefaultModelProber_MissingEnv(t *testing.T) {
	p := DefaultModelProber{Getenv: func(string) string { return "" }}
	res := p.Probe(context.Background(), "https://api.example.com/v1", "MISSING_KEY")
	if res.OK || res.Message == "" {
		t.Fatalf("expected missing env error, got %+v", res)
	}
}

func TestBuildCatalog_RoutingFallback(t *testing.T) {
	orgID := uuid.New()
	profiles := []store.ModelProfile{
		{Name: "alpha", Enabled: false},
		{Name: "beta", Enabled: true},
	}
	catalog := buildCatalog(profiles)
	if catalog.DefaultProfile != "beta" {
		t.Fatalf("default = %q, want beta", catalog.DefaultProfile)
	}

	plan := BuildSyncPlan(orgID, profiles)
	if plan.OrgID != orgID.String() {
		t.Fatalf("org_id = %q", plan.OrgID)
	}
}
