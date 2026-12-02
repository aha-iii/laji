package notify

import (
	"context"
	"log/slog"
)

// LogSMS logs OTP payloads for local development; verification flow is unchanged.
type LogSMS struct {
	logger *slog.Logger
}

// NewLogSMS returns a dev SMS driver writing structured logs.
func NewLogSMS(logger *slog.Logger) *LogSMS {
	if logger == nil {
		logger = slog.Default()
	}
	return &LogSMS{logger: logger}
}

// SendOTP logs the masked phone and OTP code.
func (l *LogSMS) SendOTP(ctx context.Context, phoneE164, code string) error {
	_ = ctx
	l.logger.Info("sms_otp",
		"driver", "log",
		"phone", MaskPhone(phoneE164),
		"code", code,
	)
	return nil
}
