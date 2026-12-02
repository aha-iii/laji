// Package otp generates, hashes, and verifies one-time passcodes.
package otp

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"time"
)

// DefaultTTL is the default OTP validity window.
const DefaultTTL = 10 * time.Minute

// GenerateNumericOTP returns an n-digit numeric code using crypto/rand.
func GenerateNumericOTP(n int) (string, error) {
	if n <= 0 {
		return "", errors.New("otp length must be positive")
	}

	const digits = "0123456789"
	out := make([]byte, n)
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate otp: %w", err)
	}
	for i := range out {
		out[i] = digits[int(buf[i])%10]
	}
	return string(out), nil
}

// HashOTP returns a hex-encoded SHA-256 digest of code for storage.
func HashOTP(code string) string {
	sum := sha256.Sum256([]byte(code))
	return hex.EncodeToString(sum[:])
}

// VerifyOTP reports whether code matches the stored hash.
func VerifyOTP(storedHash, code string) bool {
	if storedHash == "" || code == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(storedHash), []byte(HashOTP(code))) == 1
}

// Record holds a hashed OTP and consumption state for verification.
type Record struct {
	CodeHash  string
	ExpiresAt time.Time
	Consumed  bool
}

// NewRecord hashes plain and sets expiry to now+ttl.
func NewRecord(plain string, ttl time.Duration) *Record {
	if ttl == 0 {
		ttl = DefaultTTL
	}
	return &Record{
		CodeHash:  HashOTP(plain),
		ExpiresAt: time.Now().Add(ttl),
	}
}

// VerifyAndConsume checks the code, rejects expired or consumed records, and marks consumed on success.
func (r *Record) VerifyAndConsume(code string) bool {
	if r == nil || r.Consumed || time.Now().After(r.ExpiresAt) {
		return false
	}
	if !VerifyOTP(r.CodeHash, code) {
		return false
	}
	r.Consumed = true
	return true
}
