package notify

import (
	"context"
	"log/slog"
	"strings"
)

// LogEmail logs OTP payloads for local development.
type LogEmail struct {
	logger *slog.Logger
}

// NewLogEmail returns a dev email driver writing structured logs.
func NewLogEmail(logger *slog.Logger) *LogEmail {
	if logger == nil {
		logger = slog.Default()
	}
	return &LogEmail{logger: logger}
}

// SendOTP logs the masked email and OTP code.
func (l *LogEmail) SendOTP(ctx context.Context, email, code string) error {
	_ = ctx
	l.logger.Info("email_otp",
		"driver", "log",
		"email", MaskEmail(email),
		"code", code,
	)
	return nil
}

// MaskEmail masks the local part for structured logs.
func MaskEmail(email string) string {
	at := strings.Index(email, "@")
	if at <= 1 {
		return "****"
	}
	return email[:1] + "****" + email[at:]
}
