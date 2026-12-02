package auth

import "testing"

func TestHashPasswordRoundtrip(t *testing.T) {
	h, err := HashPassword("correct-horse-battery-staple-99")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	if !VerifyPassword(h, "correct-horse-battery-staple-99") {
		t.Fatal("VerifyPassword: want true for correct password")
	}
	if VerifyPassword(h, "wrong") {
		t.Fatal("VerifyPassword: want false for wrong password")
	}
}
