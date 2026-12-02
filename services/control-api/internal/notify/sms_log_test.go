package notify

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"
)

func TestLogSMS_SendOTP(t *testing.T) {
	var buf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&buf, nil))
	p := NewLogSMS(logger)

	if err := p.SendOTP(context.Background(), "+8613812345678", "123456"); err != nil {
		t.Fatalf("SendOTP: %v", err)
	}

	out := buf.String()
	if !strings.Contains(out, MaskPhone("+8613812345678")) {
		t.Fatalf("log missing masked phone %q: %s", MaskPhone("+8613812345678"), out)
	}
	if strings.Contains(out, "+8613812345678") {
		t.Fatalf("log must not contain full phone: %s", out)
	}
}
