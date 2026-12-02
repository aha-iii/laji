package auth

import (
	"testing"
	"time"
)

func TestIssuePairAndParseAccess(t *testing.T) {
	svc := NewTokenService(TokenServiceConfig{
		AccessSecret:  "test-access-secret",
		RefreshSecret: "test-refresh-secret",
		AccessTTL:     15 * time.Minute,
		RefreshTTL:    720 * time.Hour,
	})

	userID := "550e8400-e29b-41d4-a716-446655440000"
	orgID := "660e8400-e29b-41d4-a716-446655440001"
	orgRole := "owner"

	access, refresh, err := svc.IssuePair(userID, orgID, orgRole)
	if err != nil {
		t.Fatalf("IssuePair: %v", err)
	}
	if access == "" {
		t.Fatal("access token is empty")
	}
	if refresh == "" {
		t.Fatal("refresh token is empty")
	}

	claims, err := svc.ParseAccess(access)
	if err != nil {
		t.Fatalf("ParseAccess: %v", err)
	}
	if claims.Subject != userID {
		t.Fatalf("Subject = %q, want %q", claims.Subject, userID)
	}
	if claims.OrgID != orgID {
		t.Fatalf("OrgID = %q, want %q", claims.OrgID, orgID)
	}
	if claims.OrgRole != orgRole {
		t.Fatalf("OrgRole = %q, want %q", claims.OrgRole, orgRole)
	}
}

func TestIssuePairAndParseRefresh(t *testing.T) {
	svc := NewTokenService(TokenServiceConfig{
		AccessSecret:  "test-access-secret",
		RefreshSecret: "test-refresh-secret",
		AccessTTL:     15 * time.Minute,
		RefreshTTL:    720 * time.Hour,
	})

	userID := "550e8400-e29b-41d4-a716-446655440000"
	_, refresh, err := svc.IssuePair(userID, "660e8400-e29b-41d4-a716-446655440001", "owner")
	if err != nil {
		t.Fatalf("IssuePair: %v", err)
	}

	gotUserID, jti, err := svc.ParseRefresh(refresh)
	if err != nil {
		t.Fatalf("ParseRefresh: %v", err)
	}
	if gotUserID != userID {
		t.Fatalf("userID = %q, want %q", gotUserID, userID)
	}
	if jti == "" {
		t.Fatal("expected non-empty jti")
	}

	hash := HashRefreshToken(refresh)
	if hash == "" || hash == refresh {
		t.Fatalf("unexpected hash: %q", hash)
	}
}
