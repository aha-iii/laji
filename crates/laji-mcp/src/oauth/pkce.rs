//! PKCE (RFC 7636) S256 code verifier / challenge generation.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::RngCore;
use sha2::{Digest, Sha256};

/// `(code_verifier, code_challenge)` for OAuth authorization + token exchange.
pub fn generate_pkce_s256() -> (String, String) {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    let verifier = URL_SAFE_NO_PAD.encode(bytes);
    let digest = Sha256::digest(verifier.as_bytes());
    let challenge = URL_SAFE_NO_PAD.encode(digest);
    (verifier, challenge)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_verifier_and_challenge_differ_and_are_url_safe() {
        let (v, c) = generate_pkce_s256();
        assert_ne!(v, c);
        assert!(!v.contains('+') && !v.contains('/'));
        assert!(!c.contains('+') && !c.contains('/'));
    }
}
