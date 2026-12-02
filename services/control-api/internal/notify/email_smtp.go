package notify

import (
	"context"
	"fmt"
	"net/smtp"
	"strings"

	"github.com/laji/agent-control/internal/config"
)

// SMTPEmail sends OTP codes through an SMTP server.
type SMTPEmail struct {
	host     string
	port     string
	username string
	password string
	from     string
}

// NewSMTPEmail builds an SMTP email provider from config.
func NewSMTPEmail(cfg config.Config) (*SMTPEmail, error) {
	if cfg.SMTPHost == "" || cfg.SMTPFrom == "" {
		return nil, fmt.Errorf("SMTP_HOST and SMTP_FROM are required for smtp driver")
	}
	port := cfg.SMTPPort
	if port == "" {
		port = "587"
	}
	return &SMTPEmail{
		host:     cfg.SMTPHost,
		port:     port,
		username: cfg.SMTPUser,
		password: cfg.SMTPPassword,
		from:     cfg.SMTPFrom,
	}, nil
}

// SendOTP delivers a plain-text OTP email.
func (s *SMTPEmail) SendOTP(ctx context.Context, email, code string) error {
	_ = ctx

	subject := "Your verification code"
	body := fmt.Sprintf("Your verification code is: %s\r\n", code)
	msg := strings.Join([]string{
		"From: " + s.from,
		"To: " + email,
		"Subject: " + subject,
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=UTF-8",
		"",
		body,
	}, "\r\n")

	addr := fmt.Sprintf("%s:%s", s.host, s.port)
	auth := smtp.PlainAuth("", s.username, s.password, s.host)
	return smtp.SendMail(addr, auth, s.from, []string{email}, []byte(msg))
}
