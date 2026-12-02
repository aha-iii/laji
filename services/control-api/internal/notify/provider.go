// Package notify abstracts SMS and email OTP delivery drivers.
package notify

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/laji/agent-control/internal/config"
)

// SMSProvider sends OTP codes to E.164 phone numbers.
type SMSProvider interface {
	SendOTP(ctx context.Context, phoneE164, code string) error
}

// EmailProvider sends OTP codes to email addresses.
type EmailProvider interface {
	SendOTP(ctx context.Context, email, code string) error
}

// NewSMSProvider returns the configured SMS driver.
func NewSMSProvider(cfg config.Config, log *LogSMS) (SMSProvider, error) {
	switch cfg.NotifySMSDriver {
	case "log":
		if log == nil {
			return NewLogSMS(nil), nil
		}
		return log, nil
	case "aliyun":
		return NewAliyunSMS(cfg)
	default:
		return nil, fmt.Errorf("unsupported NOTIFY_SMS_DRIVER %q", cfg.NotifySMSDriver)
	}
}

// NewEmailProvider returns the configured email driver.
func NewEmailProvider(cfg config.Config, log *LogEmail) (EmailProvider, error) {
	switch cfg.NotifyEmailDriver {
	case "log":
		if log == nil {
			return NewLogEmail(nil), nil
		}
		return log, nil
	case "smtp":
		return NewSMTPEmail(cfg)
	default:
		return nil, fmt.Errorf("unsupported NOTIFY_EMAIL_DRIVER %q", cfg.NotifyEmailDriver)
	}
}

// MaskPhone masks the middle digits for structured logs.
func MaskPhone(phoneE164 string) string {
	if phoneE164 == "" {
		return "****"
	}
	digits := strings.TrimPrefix(phoneE164, "+")
	if len(digits) <= 4 {
		return "****"
	}
	return digits[:3] + "****" + digits[len(digits)-2:]
}

// SMSRateLimiter enforces per-phone send limits: 1 per minute and 10 per day.
type SMSRateLimiter struct {
	mu         sync.Mutex
	lastSend   map[string]time.Time
	dailyCount map[string]int
	dailyDay   map[string]string
}

// NewSMSRateLimiter returns an in-memory SMS rate limiter.
func NewSMSRateLimiter() *SMSRateLimiter {
	return &SMSRateLimiter{
		lastSend:   make(map[string]time.Time),
		dailyCount: make(map[string]int),
		dailyDay:   make(map[string]string),
	}
}

var (
	ErrSMSRateLimited      = errors.New("sms rate limited: wait 60 seconds between sends")
	ErrSMSDailyLimit       = errors.New("sms rate limited: daily limit reached")
)

// Allow reports whether another SMS may be sent to phone now.
func (r *SMSRateLimiter) Allow(phone string, now time.Time) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	if last, ok := r.lastSend[phone]; ok && now.Sub(last) < time.Minute {
		return ErrSMSRateLimited
	}

	day := now.UTC().Format("2006-01-02")
	if r.dailyDay[phone] != day {
		r.dailyDay[phone] = day
		r.dailyCount[phone] = 0
	}
	if r.dailyCount[phone] >= 10 {
		return ErrSMSDailyLimit
	}

	r.lastSend[phone] = now
	r.dailyCount[phone]++
	return nil
}
