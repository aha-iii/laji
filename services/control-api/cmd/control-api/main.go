// control-api is the Laji control-plane HTTP service.
package main

import (
	"context"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/laji/agent-control/internal/config"
	"github.com/laji/agent-control/internal/server"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		log.Fatalf("config: %v", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	srv, err := server.New(ctx, cfg)
	if err != nil {
		log.Fatalf("server: %v", err)
	}
	defer srv.Close()

	if err := srv.Run(ctx); err != nil {
		log.Fatalf("run: %v", err)
	}
}
