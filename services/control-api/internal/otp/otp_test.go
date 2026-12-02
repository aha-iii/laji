package otp

import (
	"testing"
	"time"
)

func TestGenerateNumericOTP(t *testing.T) {
	code, err := GenerateNumericOTP(6)
	if err != nil {
		t.Fatalf("GenerateNumericOTP: %v", err)
	}
	if len(code) != 6 {
		t.Fatalf("len(code) = %d, want 6", len(code))
	}
	for _, c := range code {
		if c < '0' || c > '9' {
			t.Fatalf("non-digit in code: %q", code)
		}
	}
}

func TestHashOTPVerifyAndConsume(t *testing.T) {
	plain, err := GenerateNumericOTP(6)
	if err != nil {
		t.Fatalf("GenerateNumericOTP: %v", err)
	}

	hash := HashOTP(plain)
	if hash == "" {
		t.Fatal("HashOTP returned empty string")
	}
	if HashOTP(plain) != hash {
		t.Fatal("HashOTP must be stable for the same input")
	}
	if !VerifyOTP(hash, plain) {
		t.Fatal("VerifyOTP: want true for correct code")
	}
	if VerifyOTP(hash, "000000") {
		t.Fatal("VerifyOTP: want false for wrong code")
	}

	rec := NewRecord(plain, time.Minute)
	if !rec.VerifyAndConsume(plain) {
		t.Fatal("VerifyAndConsume: want true on first valid attempt")
	}
	if rec.VerifyAndConsume(plain) {
		t.Fatal("VerifyAndConsume: want false after consume")
	}
}

func TestRecordExpired(t *testing.T) {
	rec := NewRecord("123456", -time.Second)
	if rec.VerifyAndConsume("123456") {
		t.Fatal("VerifyAndConsume: want false for expired record")
	}
}
