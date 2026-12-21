//! Optional cold-start measurements. These futures do not outlive the task.
//! A candidate receives generated test cards, never the user's task or window.
use super::*;
use base64::Engine;
use std::{collections::HashMap, sync::{Mutex,OnceLock}, time::Instant};

fn reserve(cfg:&ModelConfig) -> bool {
    static ATTEMPTS: OnceLock<Mutex<HashMap<(String,String,String),Instant>>> = OnceLock::new();
    let Ok(mut recent) = ATTEMPTS.get_or_init(Default::default).lock() else { return false; };
    recent.retain(|_,at| at.elapsed() < Duration::from_secs(1800));
    let key = (cfg.profile.clone(), cfg.base_url.clone(), cfg.model_id.clone());
    if recent.len() >= 128 || recent.contains_key(&key) { return false; }
    recent.insert(key, Instant::now());
    true
}

fn card(index:u32) -> Option<ChatMessage> {
    let mut img = image::RgbImage::from_pixel(384, 128, image::Rgb([250,250,250]));
    for y in 16..112 {
        for x in 16..112 {
            img.put_pixel(index*128+x,y,image::Rgb([20,40,200]));
        }
    }
    let mut buffer = std::io::Cursor::new(Vec::new());
    img.write_to(&mut buffer, image::ImageFormat::Png).ok()?;
    Some(ChatMessage::user_with_media(
        "Where is the blue square? Reply only LEFT, CENTER or RIGHT.",
        vec![ContentPart::Image {mime_type:"image/png".into(),
            source:ImageSource::InlineBase64 {data:base64::engine::general_purpose::STANDARD.encode(buffer.into_inner())}}]))
}

impl Observer {
    pub(super) async fn measure(&self) {
        let Some(candidate) = self.candidates.iter().find(|c| !evidence::eligible(c) && reserve(c)) else {return};
        let mut cfg = candidate.clone();
        cfg.require_tool_call = false;
        cfg.supports_tools = false;
        cfg.supports_reasoning = false;
        cfg.reasoning_budget_tokens = 0;
        cfg.adapter.disable_thinking = true;
        cfg.max_output_tokens = 64;
        cfg.temperature = Some(0.);
        let mut results = Vec::new();
        for (pos, expected) in [(2,"RIGHT"),(0,"LEFT"),(1,"CENTER")] {
            let Some(msg) = card(pos) else {return};
            let chat = [msg];
            let started = Instant::now();
            let attempt = async {
                let mut reader = self.client.chat_stream(&chat,&[],&cfg).await.ok()?;
                let mut text = String::new();
                let mut ttft = None;
                while let Some(item) = reader.next().await {
                    match item.ok()? {
                        ModelChunk::TextDelta(s) if text.len()+s.len() <= 32 => {
                            if !s.trim().is_empty() { ttft.get_or_insert(started.elapsed().as_millis() as u64); }
                            text.push_str(&s);
                        }
                        ModelChunk::Done{usage} => {
                            let valid = !usage.cached && !usage.estimated && usage.reasoning_tokens == Some(0);
                            if let Some(tx) = &self.usage { let _ = tx.send((cfg.clone(),usage)); }
                            return if valid && text.trim()==expected {ttft} else {None};
                        }
                        _ => return None,
                    }
                }
                None
            };
            let Ok(Some(ms)) = tokio::time::timeout(Duration::from_millis(1600), attempt).await else {return};
            results.push(ms);
        }
        tracing::info!(model=%cfg.model_id, ?results, "desktop synthetic vision calibration");
        evidence::calibrated(&cfg,results);
    }
}
