//! A local login never requires Electron, an already-running service or a
//! credential-bearing command line. ACP and login resolve the same profiles.
use laji_core::{ApprovalMode, ModelConfig, ModelRouter, PriceTable};
use laji_model::desktop_keys;
use serde::Deserialize;
use std::{
    fs,
    io::{self, IsTerminal, Read, Write},
    path::Path,
};
use zeroize::Zeroizing;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Auto {
    id: String,
    model_id: String,
    base_url: String,
    preset_id: String,
}

fn auto_config() -> Result<String> {
    let models: Vec<Auto> =
        serde_json::from_str(include_str!("../../laji-agent/src/shared/auto-models.json"))?;
    let first = &models.first().ok_or("missing Auto profiles")?.id;
    let mut text = String::from("# >>> laji-model-profiles (managed by Laji Desktop)\n");
    for m in &models {
        if m.preset_id != "opencode" {
            return Err("unsupported Auto provider".into());
        }
        let name = &m.id;
        let env = name.replace('-', "_").to_ascii_uppercase();
        text.push_str(&format!(
            r#"
[[model.profiles]]
name = "{name}"
provider = "openai_compatible"
model_id = "{}"
base_url = "{}"
api_key_env = "NERVE_MODEL_{env}"
supports_reasoning = true
extra_headers = {{ "x-opencode-session" = "laji-{name}" }}
"#,
            m.model_id, m.base_url
        ));
    }
    text.push_str("\n[model.routing.by_approval_mode]\n");
    for mode in ["ask", "auto", "read_only", "plan", "debug"] {
        text.push_str(&format!("{mode} = \"{first}\"\n"));
    }
    text.push_str("# <<< laji-model-profiles\n");
    Ok(text)
}

// A catalog probe must neither create files nor start the host. On a fresh
// installation show the exact profiles that the first login will create.
pub fn catalog() -> Result<ModelRouter> {
    let file = if laji_core::config_file_path().try_exists()? {
        laji_core::load_config_file().map_err(|_| "cannot read Laji config.toml")?
    } else {
        toml::from_str(&auto_config()?)?
    };
    ModelRouter::from_section(&file.model, PriceTable::default())
        .map_err(|_| "invalid Laji model configuration".into())
}

fn seed(path: &Path) -> Result<()> {
    let dir = path
        .parent()
        .filter(|p| p.is_absolute())
        .ok_or("invalid Laji config path")?;
    fs::create_dir_all(dir)?;
    if !dir.symlink_metadata()?.is_dir() {
        return Err("invalid Laji config directory".into());
    }
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() => return Ok(()),
        Ok(_) => return Err("invalid Laji config file".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    temp.write_all(auto_config()?.as_bytes())?;
    temp.persist_noclobber(path)?;
    Ok(())
}

fn target(profile: Option<&str>) -> Result<ModelConfig> {
    let router = catalog()?;
    let auto = router.profile_for_approval_mode(ApprovalMode::Ask);
    let name = profile
        .filter(|s| *s != "laji-default" && *s != laji_core::AUTO_PROFILE_NAME)
        .unwrap_or(&auto);
    router
        .profile(name)
        .cloned()
        .ok_or_else(|| "unknown Laji model profile".into())
}

pub fn run(profile: Option<&str>, key_stdin: bool) -> Result<()> {
    let model = target(profile)?;
    if !model.api_key_required {
        return Err("this profile does not require an API key".into());
    }
    let base = match model.base_url.as_str() {
        "" if model.provider == "anthropic" => "https://api.anthropic.com",
        "" => "https://api.openai.com",
        url => url,
    };
    let url = url::Url::parse(base)?;
    let loopback = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain("localhost")) => true,
        _ => false,
    };
    if url.scheme() != "https" && !(url.scheme() == "http" && loopback) {
        return Err("API keys require HTTPS or a loopback URL".into());
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("invalid Laji model endpoint".into());
    }
    let key = if key_stdin {
        if io::stdin().is_terminal() {
            return Err("omit --key-stdin for hidden input".into());
        }
        let mut input = Zeroizing::new(String::new());
        io::stdin().take(16385).read_to_string(&mut input)?;
        if input.len() > 16384 {
            return Err("API key too long".into());
        }
        input
    } else {
        eprintln!(
            "Laji CLI   {:?}   {:?}\n{}",
            model.profile, model.model_id, url
        );
        let portal = match url.host_str() {
            Some("opencode.ai") => Some("https://opencode.ai/auth"),
            Some("api.deepseek.com") => Some("https://platform.deepseek.com/api_keys"),
            Some("api.openai.com") => Some("https://platform.openai.com/api-keys"),
            Some("api.anthropic.com") => Some("https://console.anthropic.com/settings/keys"),
            Some("generativelanguage.googleapis.com") => Some("https://aistudio.google.com/apikey"),
            _ => None,
        };
        if let Some(link) = portal {
            eprintln!("登录服务商获取 API Key / Sign in to your provider: {link}");
            let _ = webbrowser::open(link);
        }
        Zeroizing::new(rpassword::prompt_password("API Key (输入隐藏 / hidden): ")?)
    };
    seed(&laji_core::config_file_path())?;
    if target(profile)? != model {
        return Err("Laji model configuration changed. Please retry login".into());
    }
    desktop_keys::login(&model, &key)?;
    eprintln!("已保存，请返回 Ling 验证。 / Saved. Return to Ling to verify.");
    Ok(())
}

pub fn logout(profile: Option<&str>) -> Result<()> {
    let model = target(profile)?;
    desktop_keys::logout(&model.profile)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn standalone_auto_bootstrap_preserves_existing_config() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.toml");
        seed(&path).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains("api_key ="));
        let cfg: laji_core::AgentConfigFile = toml::from_str(&text).unwrap();
        let router = ModelRouter::from_section(&cfg.model, PriceTable::default()).unwrap();
        assert!(router.profiles().len() >= 2);
        assert_eq!(
            router.profile_for_approval_mode(ApprovalMode::Ask),
            router.profiles()[0].profile
        );
        fs::write(&path, "# manual").unwrap();
        seed(&path).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "# manual");
    }
}
