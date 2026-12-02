package notify

import (
	"os"
	"testing"
	"time"

	"github.com/laji/agent-control/internal/config"
)

func TestAliyunSMSRequiresCredentials(t *testing.T) {
	if os.Getenv("ALIYUN_SMS_ACCESS_KEY") == "" {
		t.Skip("no ALIYUN_SMS_ACCESS_KEY; skipping live Aliyun SMS test")
	}

	cfg := config.Config{
		NotifySMSDriver:           "aliyun",
		AliyunSMSAccessKey:        os.Getenv("ALIYUN_SMS_ACCESS_KEY"),
		AliyunSMSSecret:           os.Getenv("ALIYUN_SMS_SECRET"),
		AliyunSMSSignName:         os.Getenv("ALIYUN_SMS_SIGN_NAME"),
		AliyunSMSTemplateRegister: os.Getenv("ALIYUN_SMS_TEMPLATE_REGISTER"),
	}

	if _, err := NewAliyunSMS(cfg); err != nil {
		t.Fatalf("NewAliyunSMS: %v", err)
	}
}

func TestSMSRateLimiter(t *testing.T) {
	lim := NewSMSRateLimiter()
	now := time.Now()
	phone := "+8613800138000"

	if err := lim.Allow(phone, now); err != nil {
		t.Fatalf("first Allow: %v", err)
	}
	if err := lim.Allow(phone, now.Add(30*time.Second)); err != ErrSMSRateLimited {
		t.Fatalf("second Allow within 60s: got %v, want ErrSMSRateLimited", err)
	}
	if err := lim.Allow(phone, now.Add(time.Minute)); err != nil {
		t.Fatalf("Allow after 60s: %v", err)
	}
}
