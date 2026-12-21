//! Negotiate before dispatch only. Never retry an interrupted response.
use super::{desktop_reasoning::Plan, ModelConfig, ProviderError};
use serde_json::{json, Value};
use std::{collections::HashMap, future::Future, sync::{LazyLock, Mutex}, time::{Duration, Instant}};

#[derive(Clone, Copy, PartialEq, Debug)]
enum Mode { Stream, NoOptions, Single }
static MODES: LazyLock<Mutex<HashMap<String, (Instant, Mode)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn fallback(err: &ProviderError, mode: Mode) -> Option<Mode> {
    let ProviderError::Http { status: 400 | 422, body, .. } = err else { return None };
    let text = body.to_ascii_lowercase();
    let data = serde_json::from_str::<Value>(&text).ok();
    let param = data.as_ref().and_then(|d| d.pointer("/error/param")).and_then(Value::as_str);
    let mentions = |name| text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .any(|s| s == name);
    if param.is_none() && !["unsupported", "not supported", "not support", "must be false",
        "unknown", "not allowed", "extra_forbidden", "unrecognized", "不支持"]
        .iter().any(|s| text.contains(s)) { return None; }
    if mode == Mode::Stream && param.map_or_else(|| mentions("stream_options"),
        |p| p.split('.').next() == Some("stream_options")) {
        Some(Mode::NoOptions)
    } else if mode != Mode::Single && param.map_or_else(|| mentions("stream") || mentions("streaming"),
        |p| p == "stream") {
        Some(Mode::Single)
    } else { None }
}

pub(super) async fn request<T, F, R>(cfg: &ModelConfig, body: &mut Value, send: F) -> Result<T, ProviderError>
where F: Fn(&Value) -> R, R: Future<Output = Result<T, ProviderError>> {
    let key = json!([cfg.provider,cfg.profile,cfg.base_url,cfg.model_id]).to_string();
    let mut mode = match cfg.adapter.desktop_stream {
        Some(false) => Mode::Single,
        Some(true) => Mode::Stream,
        None => MODES.lock().unwrap().get(&key)
            .filter(|(t,_)| t.elapsed() < Duration::from_secs(3600))
            .map_or(Mode::Stream, |(_,m)| *m),
    };
    let initial = mode;

    let plan = cfg.adapter.disable_thinking.then(|| Plan::new(cfg));
    loop {
        if mode != Mode::Stream {
            body.as_object_mut().unwrap().remove("stream_options");
            body["stream"] = json!(mode != Mode::Single);
        }
        let result = match &plan {
            Some(plan) => plan.negotiate(body, &send).await,
            None => send(body).await,
        };
        match result {
            Ok(resp) => {
                if initial != mode {
                    MODES.lock().unwrap().insert(key, (Instant::now(), mode));
                }
                return Ok(resp);
            }
            Err(err) => match fallback(&err, mode) {
                Some(next) if cfg.adapter.desktop_stream.is_none() => {
                    // Keep the same payload and reasoning choice. Only transport changes.
                    mode = next;
                }
                _ => return Err(err),
            }
        }
    }
}

// Normalize only complete assistant responses, preserving usage for the existing parser.
pub(super) fn validated_event(bytes: &[u8]) -> Option<String> {
    let mut data: Value = serde_json::from_slice(bytes).ok()?;
    if !data["error"].is_null() || data["choices"].as_array()?.len() != 1 { return None; }
    let choice = &mut data["choices"][0];
    let msg = choice["message"].take();
    if choice["finish_reason"] != "stop" || msg["content"].as_str()?.trim().is_empty()
        || !msg["refusal"].is_null() || !msg["function_call"].is_null()
        || !msg["tool_calls"].is_null() && msg["tool_calls"] != json!([])
        || !msg["role"].is_null() && msg["role"] != "assistant" { return None; }
    choice["delta"] = msg;
    Some(format!("data: {data}\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn desktop_single_rejects_truncated_and_mixed_replies() {
        let mut data = json!({"choices":[{"message":{"content":"CLICK 1 2\nTYPE ok"},"finish_reason":"stop"}],"usage":{"completion_tokens":7}});
        let event = validated_event(data.to_string().as_bytes()).unwrap();
        assert!(event.contains("completion_tokens") && event.contains("delta"));
        data["choices"][0]["finish_reason"] = json!("length");
        assert!(validated_event(data.to_string().as_bytes()).is_none());
        data["choices"][0]["finish_reason"] = json!("stop");
        data["choices"][0]["message"]["tool_calls"] = json!([{}]);
        assert!(validated_event(data.to_string().as_bytes()).is_none());
    }
}

#[cfg(test)]
mod negotiation_tests {
    use super::*;
    use super::super::{SseParser,WireNames,ModelChunk};

    #[tokio::test]
    async fn desktop_negotiates_only_before_output_and_remembers_success() {
        let cfg = ModelConfig::direct("test","desktop-negotiation","");
        let attempts = std::cell::Cell::new(0);
        let body = json!({"stream":true,"stream_options":{"include_usage":true}});
        let send = |b:&Value| {
            attempts.set(attempts.get()+1);
            let result = if b["stream"] == true {
                Err(ProviderError::Http{status:400,body:"streaming not supported".into(),retry_after:None})
            } else {
                assert!(b.get("stream_options").is_none());
                Ok(())
            };
            std::future::ready(result)
        };
        for _ in 0..2 { request(&cfg,&mut body.clone(),send).await.unwrap(); }
        assert_eq!(attempts.get(),3);
        for (status,reason) in [(429,"streaming not supported"),(400,"invalid key"),(503,"unsupported stream")] {
            assert_eq!(fallback(&ProviderError::Http{status,body:reason.into(),retry_after:None}, Mode::Stream),None);
        }
    }

    #[test]
    fn desktop_json_keeps_multiline_commands_and_usage() {
        let reply = json!({"choices":[{"message":{"content":"CLICK 20 30\nTYPE hello"},"finish_reason":"stop"}],
            "usage":{"prompt_tokens":10,"completion_tokens":7,"completion_tokens_details":{"reasoning_tokens":2}}});
        let mut parser = SseParser::new(WireNames::default());
        let chunks = parser.feed_line(&validated_event(reply.to_string().as_bytes()).unwrap()).chunks;
        assert!(chunks.iter().any(|c|matches!(c,Ok(ModelChunk::TextDelta(s)) if s=="CLICK 20 30\nTYPE hello")));
        assert!(parser.finish().iter().any(|c|matches!(c,Ok(ModelChunk::Done{usage}) if usage.reasoning_tokens==Some(2))));
    }
}

#[cfg(test)]
mod http_tests {
    use super::*;
    use super::super::{stream,ModelChunk};
    use futures::StreamExt;
    use tokio::{io::{AsyncReadExt,AsyncWriteExt},net::TcpListener};

    #[tokio::test]
    async fn desktop_http_rejection_json_cache_and_chat_isolation() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut cfg = ModelConfig::direct("test","json",format!("http://{}",listener.local_addr().unwrap()));
        cfg.adapter.disable_thinking = true;
        cfg.adapter.desktop_reasoning = Some(vec![]);
        let server = tokio::spawn(async move {
            for i in 0..4 {
                let (mut socket,_) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let body = loop {
                    assert!(socket.read_buf(&mut request).await.unwrap() > 0);
                    let Some(pos) = request.windows(4).position(|part|part==b"\r\n\r\n") else {continue};
                    let headers = String::from_utf8_lossy(&request[..pos]).to_ascii_lowercase();
                    let len: usize = headers.lines().find_map(|line|line.strip_prefix("content-length: "))
                        .unwrap().parse().unwrap();
                    if request.len() >= pos+4+len {
                        break serde_json::from_slice::<Value>(&request[pos+4..]).unwrap();
                    }
                };
                assert_eq!(body["stream"],i==0 || i==3);
                assert_eq!(body.get("stream_options").is_some(),i==0 || i==3);
                let (status,kind,payload) = match i {
                    0 => ("400 Bad Request","application/json", r#"{"error":{"param":"stream","message":"unsupported stream"}}"#),
                    3 => ("200 OK","text/event-stream","data: {\"choices\":[{\"delta\":{\"content\":\"chat\"}}]}\n\ndata: [DONE]\n\n"),
                    _ => ("200 OK","application/json; charset=utf-8",r#"{"choices":[{"message":{"role":"assistant","content":"CLICK 20 30\nTYPE hello"},"finish_reason":"stop"}]}"#),
                };
                socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",payload.len()).as_bytes()).await.unwrap();
            }
        });
        let http = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(3)).build().unwrap();
        for expected in ["CLICK 20 30\nTYPE hello","CLICK 20 30\nTYPE hello","chat"] {
            cfg.adapter.disable_thinking = expected != "chat";
            let mut result = stream(&http,None,&[],&[],&cfg).await.unwrap();
            let mut text = String::new();
            let mut done = 0;
            while let Some(chunk) = result.next().await {
                match chunk.unwrap() {
                    ModelChunk::TextDelta(t) => text.push_str(&t),
                    ModelChunk::Done{..} => done+=1,
                    _ => {}
                }
            }
            assert_eq!(text,expected);
            assert_eq!(done,1);
        }
        server.await.unwrap();
    }
}
