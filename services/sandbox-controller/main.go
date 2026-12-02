// Cloud Agent VM sandbox controller (scaffold).
//
// POST /sandboxes → clone repo, start remote lajid, return endpoint URL.
// Production: wire to your VM pool / Kubernetes Job API.

package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"time"
)

type createSandboxRequest struct {
	WorkspaceRoot string `json:"workspace_root"`
	GitURL        string `json:"git_url"`
	Branch        string `json:"branch"`
}

type createSandboxResponse struct {
	SandboxID string `json:"sandbox_id"`
	Endpoint  string `json:"endpoint"`
	Status    string `json:"status"`
}

func main() {
	addr := env("SANDBOX_CONTROLLER_ADDR", ":8091")
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("POST /sandboxes", createSandbox)
	log.Printf("sandbox-controller listening on %s", addr)
	log.Fatal(http.ListenAndServe(addr, mux))
}

func createSandbox(w http.ResponseWriter, r *http.Request) {
	var req createSandboxRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if req.WorkspaceRoot == "" && req.GitURL == "" {
		http.Error(w, "workspace_root or git_url required", http.StatusBadRequest)
		return
	}
	// Scaffold: return a placeholder endpoint. Replace with VM provision + daemon start.
	id := "sb-" + time.Now().UTC().Format("20060102150405")
	resp := createSandboxResponse{
		SandboxID: id,
		Endpoint:  env("SANDBOX_PLACEHOLDER_ENDPOINT", "unix:///tmp/lajid.sock"),
		Status:    "pending",
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}
