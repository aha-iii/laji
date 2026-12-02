// Package server implements the control-api HTTP surface and lifecycle.
package server

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/laji/agent-control/internal/auth"
	"github.com/laji/agent-control/internal/config"
	"github.com/laji/agent-control/internal/handler"
	"github.com/laji/agent-control/internal/middleware"
	"github.com/laji/agent-control/internal/notify"
	"github.com/laji/agent-control/internal/store"
)

// Server wraps the HTTP listener, router, and database pool.
type Server struct {
	cfg    config.Config
	pool   *pgxpool.Pool
	tokens *auth.TokenService
	users  *store.UserStore
	router chi.Router
	http   *http.Server
}

// New connects to PostgreSQL, verifies connectivity, and builds the HTTP server.
func New(ctx context.Context, cfg config.Config) (*Server, error) {
	pool, err := pgxpool.New(ctx, cfg.DatabaseURL)
	if err != nil {
		return nil, fmt.Errorf("db pool: %w", err)
	}

	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("db ping: %w", err)
	}

	s := &Server{
		cfg:    cfg,
		pool:   pool,
		tokens: auth.NewTokenService(auth.TokenServiceConfig{
			AccessSecret:  cfg.JWTAccessSecret,
			RefreshSecret: cfg.JWTRefreshSecret,
			AccessTTL:     cfg.JWTAccessTTL,
			RefreshTTL:    cfg.JWTRefreshTTL,
		}),
		users: store.NewUserStore(pool),
	}
	s.router = s.routes()
	s.http = &http.Server{
		Addr:         ":" + cfg.ControlAPIPort,
		Handler:      s.router,
		ReadTimeout:  15 * time.Second,
		WriteTimeout: 15 * time.Second,
	}

	return s, nil
}

func (s *Server) routes() chi.Router {
	r := chi.NewRouter()
	r.Get("/health", healthHandler)
	r.Mount("/api/v1/auth", s.authRoutes())
	r.Mount("/api/v1/orgs", s.orgRoutes())
	r.Mount("/api/v1/models", s.modelRoutes())
	r.Mount("/api/v1/catalog", s.catalogRoutes())
	r.Mount("/api/v1/sync-plan", s.syncPlanRoutes())
	return r
}

func (s *Server) orgRoutes() http.Handler {
	orgs := store.NewOrgStore(s.pool)
	h := handler.NewOrgHandler(orgs, s.users)

	r := chi.NewRouter()
	r.Use(middleware.RequireAuth(s.tokens, s.users))
	r.Get("/current", h.GetCurrent)
	r.Get("/current/members", h.ListMembers)
	r.Get("/current/subscription", h.GetSubscription)
	return r
}

func (s *Server) modelRoutes() http.Handler {
	models := store.NewModelStore(s.pool)
	h := handler.NewModelHandler(handler.ModelHandlerDeps{
		Models: models,
		Audit:  store.NewAuditStore(s.pool),
	})

	r := chi.NewRouter()
	r.Use(middleware.RequireAuth(s.tokens, s.users))
	r.Get("/", h.List)
	r.Post("/", h.Create)
	r.Patch("/{name}", h.Patch)
	r.Post("/{name}/probe", h.Probe)
	return r
}

func (s *Server) catalogRoutes() http.Handler {
	models := store.NewModelStore(s.pool)
	h := handler.NewCatalogHandler(models)

	r := chi.NewRouter()
	r.Use(middleware.RequireAuth(s.tokens, s.users))
	r.Get("/", h.Get)
	return r
}

func (s *Server) syncPlanRoutes() http.Handler {
	models := store.NewModelStore(s.pool)
	h := handler.NewSyncPlanHandler(models)

	r := chi.NewRouter()
	r.Use(middleware.RequireAuthOrDaemonToken(
		s.cfg.DaemonToken,
		middleware.RequireAuth(s.tokens, s.users),
	))
	r.Get("/", h.Get)
	return r
}

func (s *Server) protectedStubRoutes() http.Handler {
	r := chi.NewRouter()
	r.Use(middleware.RequireAuth(s.tokens, s.users))
	r.Handle("/*", notImplemented())
	return r
}

func (s *Server) authRoutes() http.Handler {
	logEmail := notify.NewLogEmail(nil)
	logSMS := notify.NewLogSMS(nil)
	email, err := notify.NewEmailProvider(s.cfg, logEmail)
	if err != nil {
		log.Printf("warn: email provider: %v", err)
	}
	sms, err := notify.NewSMSProvider(s.cfg, logSMS)
	if err != nil {
		log.Printf("warn: sms provider: %v", err)
	}

	authH := handler.NewAuthHandler(handler.AuthHandlerDeps{
		Pool:    s.pool,
		Users:   s.users,
		Codes:   store.NewCodeStore(s.pool),
		Audit:   store.NewAuditStore(s.pool),
		Tokens:  s.tokens,
		Refresh: store.NewRefreshTokenStore(s.pool),
		Orgs:    store.NewOrgStore(s.pool),
		Email:   email,
		SMS:     sms,
	})

	r := chi.NewRouter()
	r.Post("/register/email", authH.RegisterEmail)
	r.Post("/register/phone", authH.RegisterPhone)
	r.Post("/register/phone/complete", authH.RegisterPhoneComplete)
	r.Post("/verify/email", authH.VerifyEmail)
	r.Post("/verify/email/resend", authH.ResendEmailOTP)
	r.Post("/phone/send", authH.SendPhoneOTP)
	r.Post("/verify/phone", authH.VerifyPhone)
	r.Post("/login", authH.LoginEmail)
	r.Post("/login/phone", authH.LoginPhone)
	r.Post("/refresh", authH.Refresh)
	r.Post("/logout", authH.Logout)

	meH := handler.NewMeHandler(s.users, store.NewOrgStore(s.pool))
	r.Group(func(r chi.Router) {
		r.Use(middleware.RequireAuth(s.tokens, s.users))
		r.Get("/me", meH.Get)
		r.Patch("/me", meH.Patch)
	})
	return r
}

func healthHandler(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
}

func stubRoutes() http.Handler {
	r := chi.NewRouter()
	r.Handle("/*", notImplemented())
	return r
}

func notImplemented() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotImplemented)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "not implemented"})
	})
}

// Run listens until ctx is cancelled, then shuts down gracefully.
func (s *Server) Run(ctx context.Context) error {
	errCh := make(chan error, 1)
	go func() {
		log.Printf("control-api listening on %s", s.http.Addr)
		if err := s.http.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := s.http.Shutdown(shutdownCtx); err != nil {
			return fmt.Errorf("shutdown: %w", err)
		}
		return nil
	case err := <-errCh:
		if err != nil {
			return err
		}
		return nil
	}
}

// Close releases the database pool.
func (s *Server) Close() {
	if s.pool != nil {
		s.pool.Close()
	}
}
