// Package config loads control-api runtime settings from environment variables.
package config

import (
	"fmt"
	"os"
	"time"
)

// Config holds process-wide settings for the control API.
type Config struct {
	DatabaseURL      string
	ControlAPIPort   string
	JWTAccessSecret  string
	JWTRefreshSecret string
	JWTAccessTTL     time.Duration
	JWTRefreshTTL    time.Duration

	NotifySMSDriver   string
	NotifyEmailDriver string

	DaemonToken string

	AliyunSMSAccessKey        string
	AliyunSMSSecret           string
	AliyunSMSSignName         string
	AliyunSMSTemplateRegister string

	SMTPHost     string
	SMTPPort     string
	SMTPUser     string
	SMTPPassword string
	SMTPFrom     string
}

// Load reads configuration from the environment and validates required fields.
func Load() (Config, error) {
	cfg := Config{
		ControlAPIPort:    envOrDefault("CONTROL_API_PORT", "8796"),
		JWTAccessTTL:      durationOrDefault("JWT_ACCESS_TTL", 15*time.Minute),
		JWTRefreshTTL:     durationOrDefault("JWT_REFRESH_TTL", 720*time.Hour),
		NotifySMSDriver:   envOrDefault("NOTIFY_SMS_DRIVER", "log"),
		NotifyEmailDriver: envOrDefault("NOTIFY_EMAIL_DRIVER", "log"),
	}

	cfg.AliyunSMSAccessKey = os.Getenv("ALIYUN_SMS_ACCESS_KEY")
	cfg.AliyunSMSSecret = os.Getenv("ALIYUN_SMS_SECRET")
	cfg.AliyunSMSSignName = os.Getenv("ALIYUN_SMS_SIGN_NAME")
	cfg.AliyunSMSTemplateRegister = os.Getenv("ALIYUN_SMS_TEMPLATE_REGISTER")

	cfg.SMTPHost = os.Getenv("SMTP_HOST")
	cfg.SMTPPort = envOrDefault("SMTP_PORT", "587")
	cfg.SMTPUser = os.Getenv("SMTP_USER")
	cfg.SMTPPassword = os.Getenv("SMTP_PASSWORD")
	cfg.SMTPFrom = os.Getenv("SMTP_FROM")
	cfg.DaemonToken = os.Getenv("DAEMON_TOKEN")

	var missing []string

	cfg.DatabaseURL = os.Getenv("DATABASE_URL")
	if cfg.DatabaseURL == "" {
		missing = append(missing, "DATABASE_URL")
	}

	cfg.JWTAccessSecret = os.Getenv("JWT_ACCESS_SECRET")
	if cfg.JWTAccessSecret == "" {
		missing = append(missing, "JWT_ACCESS_SECRET")
	}

	cfg.JWTRefreshSecret = os.Getenv("JWT_REFRESH_SECRET")
	if cfg.JWTRefreshSecret == "" {
		missing = append(missing, "JWT_REFRESH_SECRET")
	}

	if len(missing) > 0 {
		return Config{}, fmt.Errorf("missing required environment variables: %v", missing)
	}

	if _, err := time.ParseDuration(os.Getenv("JWT_ACCESS_TTL")); os.Getenv("JWT_ACCESS_TTL") != "" && err != nil {
		return Config{}, fmt.Errorf("JWT_ACCESS_TTL: %w", err)
	}
	if _, err := time.ParseDuration(os.Getenv("JWT_REFRESH_TTL")); os.Getenv("JWT_REFRESH_TTL") != "" && err != nil {
		return Config{}, fmt.Errorf("JWT_REFRESH_TTL: %w", err)
	}

	return cfg, nil
}

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func durationOrDefault(key string, fallback time.Duration) time.Duration {
	raw := os.Getenv(key)
	if raw == "" {
		return fallback
	}
	d, err := time.ParseDuration(raw)
	if err != nil {
		return fallback
	}
	return d
}
