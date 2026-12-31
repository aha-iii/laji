//! Laji credentials for private in-process hosts. Desktop sync replaces its own
//! snapshot. Explicit CLI logins have separate slots so a desktop restart cannot
//! erase, move or silently change a CLI authorization.
//! The OS vault holds a random data key per canonical config directory. The
//! authenticated snapshot is replaced as a unit, including removals and Auto.
use keyring::Entry;
use laji_core::ModelConfig;
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};
use zeroize::Zeroizing;

const MAX: u64 = 1024 * 1024;
const DESKTOP: &str = "cli-models.v1.enc";
const SERVICE: &str = "Laji CLI model credentials v1";
static LOCAL: AtomicBool = AtomicBool::new(false);

/// Only private embedded clients opt in. A shared daemon must never offer a
/// remote caller access to the current user's desktop vault.
pub fn enable_local() {
    LOCAL.store(true, Ordering::Relaxed);
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    profile: String,
    provider: String,
    model_id: String,
    base_url: String,
    api_key_env: String,
    secret: String,
}

impl Drop for Record {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.secret.zeroize();
    }
}

fn directory() -> Option<PathBuf> {
    let dir = laji_core::config_dir();
    if !dir.is_absolute() || !dir.symlink_metadata().ok()?.is_dir() {
        return None;
    }
    dir.canonicalize().ok()
}

fn entry(dir: &Path) -> Option<Entry> {
    let id = format!("{:x}", Sha256::digest(dir.as_os_str().as_encoded_bytes()));
    Entry::new(SERVICE, &id).ok()
}

fn cipher(store: &Entry, create: bool) -> Option<aead::LessSafeKey> {
    let bytes = match store.get_secret() {
        Ok(v) => Zeroizing::new(v),
        Err(keyring::Error::NoEntry) if create => {
            let mut v = Zeroizing::new(vec![0; 32]);
            SystemRandom::new().fill(&mut v).ok()?;
            store.set_secret(&v).ok()?;
            v
        }
        _ => return None,
    };
    Some(aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, &bytes).ok()?,
    ))
}

fn bounded(input: impl Read) -> Option<Zeroizing<Vec<u8>>> {
    let mut data = Zeroizing::new(Vec::new());
    input.take(MAX + 1).read_to_end(&mut data).ok()?;
    (data.len() as u64 <= MAX).then_some(data)
}

/// No secret-bearing parser, OS or I/O errors cross the CLI boundary.
pub fn sync(input: impl Read) -> Result<(), &'static str> {
    let update = || {
        let dir = directory()?;
        let bytes = bounded(input)?;
        let records: Vec<Record> = serde_json::from_slice(&bytes).ok()?;
        replace(&dir, DESKTOP, &records, || cipher(&entry(&dir)?, true))
    };
    update().ok_or("cannot save Laji CLI credentials in the system credential store")
}

fn replace(
    dir: &Path,
    file: &str,
    records: &[Record],
    key: impl FnOnce() -> Option<aead::LessSafeKey>,
) -> Option<()> {
    // Serialize first use across Desktop sync and concurrent CLI authorizations.
    // Otherwise two different master keys can be created for one directory.
    let lock_path = dir.join(".cli-credentials.lock");
    if lock_path.symlink_metadata().is_ok_and(|m| !m.is_file()) {
        return None;
    }
    let lock = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .read(true)
        .open(lock_path)
        .ok()?;
    lock.lock().ok()?;
    let path = dir.join(file);
    if records.is_empty() {
        return match fs::remove_file(path) {
            Ok(()) => Some(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(()),
            _ => None,
        };
    }
    let mut bytes = Zeroizing::new(serde_json::to_vec(records).ok()?);
    if bytes.len() + 28 > MAX as usize {
        return None;
    }
    let key = key()?;
    let mut nonce = [0; 12];
    SystemRandom::new().fill(&mut nonce).ok()?;
    key.seal_in_place_append_tag(
        aead::Nonce::assume_unique_for_key(nonce),
        aead::Aad::from(file.as_bytes()),
        &mut *bytes,
    )
    .ok()?;
    let mut temp = tempfile::NamedTempFile::new_in(dir).ok()?;
    temp.write_all(&nonce).ok()?;
    temp.write_all(&bytes).ok()?;
    temp.as_file().sync_all().ok()?;
    temp.persist(path).ok()?;
    Some(())
}

fn slot(profile: &str) -> String {
    format!("cli-login-{:x}.enc", Sha256::digest(profile.as_bytes()))
}

/// An explicit CLI login is scoped to one local configuration and one concrete
/// profile. Changing its endpoint, provider, key slot or model invalidates it.
pub fn login(model: &ModelConfig, key: &str) -> Result<(), &'static str> {
    let dir = directory().ok_or("invalid Laji config directory")?;
    let key = key.trim();
    if key.is_empty()
        || key.len() > 16384
        || key.chars().any(char::is_control)
        || model.profile.is_empty()
    {
        return Err("invalid profile or empty API key");
    }
    let record = Record {
        profile: model.profile.clone(),
        provider: model.provider.clone(),
        model_id: model.model_id.clone(),
        base_url: model.base_url.clone(),
        api_key_env: model.api_key_env.clone(),
        secret: key.to_owned(),
    };
    replace(&dir, &slot(&model.profile), &[record], || {
        cipher(&entry(&dir)?, true)
    })
    .ok_or("cannot save Laji CLI credentials. Unlock the system credential store and try again")
}

pub fn logout(profile: &str) -> Result<(), &'static str> {
    let dir = directory().ok_or("invalid Laji config directory")?;
    replace(&dir, &slot(profile), &[], || None).ok_or("cannot remove Laji CLI credentials")
}

pub(crate) fn lookup(config: &ModelConfig) -> Option<String> {
    if !LOCAL.load(Ordering::Relaxed) || config.profile.is_empty() {
        return None;
    }
    let dir = directory()?;
    for file in [slot(&config.profile), DESKTOP.to_owned()] {
        let path = dir.join(&file);
        if !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
            continue;
        }
        let bytes = bounded(fs::File::open(path).ok()?)?;
        if let Some(key) = resolve(bytes, &file, &entry(&dir)?, config) {
            return Some(key);
        }
    }
    None
}

fn resolve(
    mut bytes: Zeroizing<Vec<u8>>,
    file: &str,
    store: &Entry,
    config: &ModelConfig,
) -> Option<String> {
    if bytes.len() < 28 {
        return None;
    }
    let (prefix, body) = bytes.split_at_mut(12);
    let nonce = aead::Nonce::try_assume_unique_for_key(prefix).ok()?;
    let plain = cipher(store, false)?
        .open_in_place(nonce, aead::Aad::from(file.as_bytes()), body)
        .ok()?;
    let records: Vec<Record> = serde_json::from_slice(plain).ok()?;
    records
        .iter()
        .find(|r| {
            r.profile == config.profile
                && r.provider == config.provider
                && r.model_id == config.model_id
                && r.base_url == config.base_url
                && r.api_key_env == config.api_key_env
                && !r.secret.trim().is_empty()
        })
        .map(|r| r.secret.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_are_scoped_rotatable_and_removable() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Entry::new_with_credential(Box::<keyring::mock::MockCredential>::default());
        let mut record = Record {
            profile: "second".into(),
            provider: "openai_compatible".into(),
            model_id: "test".into(),
            base_url: "https://example.invalid/v1".into(),
            api_key_env: "SECOND".into(),
            secret: "fixture-sample".into(),
        };
        let model: ModelConfig = serde_json::from_value(serde_json::json!({
            "profile": record.profile, "provider": record.provider, "model_id": record.model_id,
            "base_url": record.base_url, "api_key_env": record.api_key_env,
        }))
        .unwrap();
        let path = dir.path().join(DESKTOP);
        let write = |r: &Record| {
            replace(dir.path(), DESKTOP, std::slice::from_ref(r), || {
                cipher(&vault, true)
            })
            .unwrap()
        };
        let read = || bounded(fs::File::open(&path).unwrap()).unwrap();
        let get = |m: &ModelConfig| resolve(read(), DESKTOP, &vault, m);
        write(&record);
        assert_eq!(get(&model).as_deref(), Some("fixture-sample"));
        assert!(!read()
            .windows(record.secret.len())
            .any(|w| w == record.secret.as_bytes()));
        assert!(resolve(read(), &slot("second"), &vault, &model).is_none());
        let mut spoiled = read();
        spoiled[20] ^= 1;
        assert!(resolve(spoiled, DESKTOP, &vault, &model).is_none());
        for field in ["profile", "provider", "model_id", "base_url", "api_key_env"] {
            let mut value = serde_json::to_value(&model).unwrap();
            value[field] = "other".into();
            assert!(get(&serde_json::from_value(value).unwrap()).is_none());
        }
        record.secret = "rotated".into();
        write(&record);
        assert_eq!(get(&model).as_deref(), Some("rotated"));
        replace(dir.path(), DESKTOP, &[], || None).unwrap();
        assert!(!path.exists());
    }
}
