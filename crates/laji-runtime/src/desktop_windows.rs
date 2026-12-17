//! Adapt only the two pet-hands tools already permitted by the effective registry.
//! Calls retain their original name/kind, so policy, approvals and MCP filters still apply.
use std::{path::{Path, PathBuf}, sync::Arc, time::Duration};
use async_trait::async_trait;
use base64::Engine;
use laji_core::{AgentResult, RunSideEvent, Tool, ToolDefinition, ToolInvocationResult, ToolKind};
use laji_tools::{err_output, ok_output, ToolRegistry};
use serde_json::{json, Value};

const RUN: &str = "mcp:pet-hands:run_steps";
const SCREEN: &str = "mcp:pet-hands:screen";
struct Adapter(Arc<dyn Tool>);

// Select before the usual permission/allowlist filters. Never install a tool
// or silently retry a failed operation on a different desktop driver.
pub(crate) fn select(registry: ToolRegistry, prompt: &str) -> ToolRegistry {
    let lower = prompt.trim_start().to_ascii_lowercase();
    let plugin = ["使用", "用", "use "].iter().any(|prefix| {
        lower.strip_prefix(prefix)
            .and_then(|s| s.trim_start().strip_prefix("pet-hands"))
            .is_some_and(|rest| !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '-'))
    });
    if plugin {
        registry.without_tool_names(&["builtin:computer_use".into()])
    } else {
        registry.without_mcp_servers(&["pet-hands".into()])
    }
}

pub(crate) fn attach(mut registry: ToolRegistry) -> ToolRegistry {
    for name in [RUN, SCREEN] {
        if let Some(tool) = registry.get(name) {
            if tool.definition().kind != ToolKind::Execute { continue; }
            registry = registry.without_tool_names(&[name.to_owned()]);
            registry.register(Arc::new(Adapter(tool)));
        }
    }
    registry
}

fn pinned(v: &Value) -> bool {
    ["pid", "window_id"].iter().all(|key| v[key].as_u64().is_some_and(|n| n > 0))
}

fn checked_batch(args: &Value) -> Option<Vec<Value>> {
    let extra = &args["extra"];
    let steps = args["steps"].as_array()?;
    if !pinned(extra) || extra.as_object()?.len() != 2 || !(1..=8).contains(&steps.len()) {
        return None;
    }
    let mut batch = Vec::new();
    for step in steps {
        let fields = &step["args"];
        if step.as_object()?.len() != 2 || fields.as_object()?.len() != 1 { return None; }
        match step["tool"].as_str()? {
            "press_key" if matches!(fields["key"].as_str()?, "tab"|"escape"|"up"|"down"|"left"|"right"|"home"|"end"|"pagedown"|"pageup") => {}
            "type_text" if (1..=512).contains(&fields["text"].as_str()?.len())
                && !fields["text"].as_str()?.chars().any(char::is_control) => {}
            "click" if (1..=256).contains(&fields["name"].as_str()?.trim().len()) => {}
            _ => return None,
        }
        batch.push(json!({"steps":[step],"extra":extra}));
    }
    Some(batch)
}

fn shots_root() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("PET_HANDS_SHOT_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(path));
    }
    Some(PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("laji/pet-hands/shots"))
}

fn shot(path: &Path, root: &Path, since: std::time::SystemTime) -> Option<Vec<u8>> {
    let path = path.canonicalize().ok()?;
    let root = root.canonicalize().ok()?;
    let metadata = path.metadata().ok()?;
    if path.parent()? != root || !metadata.is_file() || metadata.len() > 4*1024*1024
        || metadata.modified().ok()? < since { return None; }
    let stem = path.file_stem()?.to_str()?;
    if !stem.chars().all(|c| c.is_ascii_digit() || c == '-') { return None; }
    let bytes = std::fs::read(path).ok()?;
    (bytes.starts_with(b"\x89PNG\r\n\x1a\n") || bytes.starts_with(&[255,216,255])).then_some(bytes)
}

#[async_trait]
impl Tool for Adapter {
    fn name(&self) -> &str { self.0.name() }

    fn definition(&self) -> ToolDefinition {
        let mut def = self.0.definition();
        let properties = &mut def.parameters_schema["properties"];
        if self.name() == RUN {
            properties["paced"] = json!({"type":"boolean","description":"Prefer true for 1–8 reversible steps pinned to extra.pid and extra.window_id. Each step has tool and args, either press_key(key navigation only), click(name) or type_text(text). Stops between steps on cancellation. Exclude confirmations."});
        } else {
            properties["condition"] = json!({"type":"string","description":"Optional short visual question for two window samples. Requires explicit pid and window_id. No actions."});
        }
        def
    }

    async fn invoke(&self, raw: &str, workspace: &Path) -> AgentResult<ToolInvocationResult> {
        let Some(ctx) = laji_core::current_run() else {
            return self.execute(raw, workspace).await;
        };
        tokio::select! {
            biased;
            _ = ctx.wait_tool_interrupt() => Ok(err_output("队列已取消。当前在途操作可能已执行，勿重放。")),
            result = self.execute(raw, workspace) => result,
        }
    }
}

impl Adapter {
    async fn execute(&self, raw: &str, workspace: &Path) -> AgentResult<ToolInvocationResult> {
        let Ok(args) = serde_json::from_str::<Value>(raw) else { return Ok(err_output("需要 JSON 参数")); };
        if self.name() == RUN && args["paced"] == true {
            let Some(batch) = checked_batch(&args) else {
                return Ok(err_output("需绑定 extra.pid、window_id，使用 1–8 个受支持步骤。未执行。"));
            };
            let total = batch.len() as u32;
            for (i, step) in batch.into_iter().enumerate() {
                let result = self.0.invoke(&step.to_string(), workspace).await?;
                if !result.ok {
                    return Ok(err_output(format!("已完成 {i}/{total} 步，当前步可能部分执行。{}",result.output)));
                }
                if let Some(ctx) = laji_core::current_run() {
                    if let (Some(tx),Some(call_id)) = (&ctx.side_events,ctx.current_tool_call_id()) {
                        let _ = tx.send(RunSideEvent::ToolProgress { call_id, phase:"desktop".into(),
                            detail:format!("已下发 {}/{total}", i+1), done:i as u32+1,total });
                    }
                }
            }
            return Ok(ok_output(format!("已下发 {total} 步，请核对窗口状态。")));
        }
        if self.name() == SCREEN && args.get("condition").is_some() {
            let Some(observer) = laji_core::current_run().and_then(|r| r.desktop_observer) else {
                return Ok(err_output("未配置视觉模型。"));
            };
            let condition = args["condition"].as_str().unwrap_or("").trim();
            if !pinned(&args) || !(1..=160).contains(&condition.chars().count()) {
                return Ok(err_output("须指定 pid、window_id 和 1–160 字的条件。"));
            }
            let Some(root) = shots_root() else { return Ok(err_output("截图目录未配置。")); };
            let params = json!({"pid":args["pid"],"window_id":args["window_id"]}).to_string();
            let (tx,rx) = tokio::sync::watch::channel(None);
            let capture = async move {
                let mut last = Vec::new();
                for seq in 1..=2 {
                    let since = std::time::SystemTime::now();
                    let out = self.0.invoke(&params,workspace).await.ok()?;
                    if !out.ok { return None }
                    let data: Value = serde_json::from_str(&out.output).ok()?;
                    let bytes = shot(Path::new(data["saved_to"].as_str()?), &root, since)?;
                    if bytes != last {
                        let _ = tx.send(Some((seq,base64::engine::general_purpose::STANDARD.encode(&bytes))));
                        last = bytes;
                    }
                    if seq == 1 { tokio::time::sleep(Duration::from_millis(300)).await; }
                }
                Some(())
            };
            let (sample, verdict) = tokio::join!(capture, observer.observe(condition,rx));
            return Ok(match (sample, verdict) {
                (Some(()),Ok(msg)) => ok_output(msg),
                _ => err_output("未能判读窗口，未执行动作。"),
            });
        }
        self.0.invoke(raw, workspace).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_pinning_prevalidates_entire_plan() {
        let mut args = json!({"extra":{"pid":1,"window_id":2},"steps":[
            {"tool":"press_key","args":{"key":"tab"}},{"tool":"type_text","args":{"text":"hello"}}]});
        let batch = checked_batch(&args).unwrap();
        assert_eq!(batch.len(),2);
        assert_eq!(batch[1]["extra"],args["extra"]);
        args["steps"][1]["args"]["pid"] = json!(3);
        assert!(checked_batch(&args).is_none());
        args["steps"][1] = json!({"tool":"press_key","args":{"key":"enter"}});
        assert!(checked_batch(&args).is_none());
        assert!(attach(ToolRegistry::empty()).get(RUN).is_none());
    }
    #[test]
    fn screenshots_stay_inside_driver_cache() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let file = dir.path().join("20261216-120000-123.png");
        std::fs::write(&file,b"\x89PNG\r\n\x1a\n").unwrap();
        assert!(shot(&file,dir.path(),std::time::UNIX_EPOCH).is_some());
        assert!(shot(&file,outside.path(),std::time::UNIX_EPOCH).is_none());
    }

    struct RejectSecond(std::sync::atomic::AtomicUsize);
    #[async_trait]
    impl Tool for RejectSecond {
        fn name(&self) -> &str { RUN }
        fn definition(&self) -> ToolDefinition {
            ToolDefinition { name: RUN.into(), description: String::new(), kind: ToolKind::Execute,
                parameters_schema:json!({"properties":{}}) }
        }
        async fn invoke(&self, raw:&str, _: &Path) -> AgentResult<ToolInvocationResult> {
            let data:Value = serde_json::from_str(raw).unwrap();
            assert_eq!(data["steps"].as_array().unwrap().len(),1);
            assert_eq!(data["extra"]["window_id"],2);
            if self.0.fetch_add(1,std::sync::atomic::Ordering::SeqCst) == 1 {
                return Ok(err_output("stale window"));
            }
            Ok(ok_output("ok".into()))
        }
    }

    #[test]
    fn builtin_is_default_and_plugin_is_explicit_only() {
        let mut both = ToolRegistry::builtin();
        both.register(Arc::new(RejectSecond(std::sync::atomic::AtomicUsize::new(0))));
        for prompt in ["操作 Chrome", "不要使用 pet-hands", "使用 computer_use", "use pet-hands-extra"] {
            let selected = select(both.snapshot(), prompt);
            assert!(selected.get(RUN).is_none());
            #[cfg(any(windows, target_os = "macos"))]
            assert_eq!(selected.kind_of("builtin:computer_use"), Some(ToolKind::Execute));
        }
        for prompt in ["使用 pet-hands 操作", "用pet-hands打开", "Use pet-hands now"] {
            let selected = select(both.snapshot(), prompt);
            assert!(selected.get("builtin:computer_use").is_none());
            assert!(selected.get(RUN).is_some());
            assert!(select(ToolRegistry::empty(), prompt).get(RUN).is_none());
        }
    }

    #[tokio::test]
    async fn adapter_keeps_execute_and_discards_tail_on_error() {
        let backend = Arc::new(RejectSecond(std::sync::atomic::AtomicUsize::new(0)));
        let mut registry = ToolRegistry::empty();
        registry.register(backend.clone());
        let registry = attach(registry);
        assert_eq!(registry.kind_of(RUN),Some(ToolKind::Execute));
        let step = json!({"tool":"press_key","args":{"key":"tab"}});
        let args = json!({"extra":{"pid":1,"window_id":2},"steps":[step,step,step],"paced":true});
        let out = registry.invoke(RUN,&args.to_string(),Path::new(".")).await.unwrap();
        assert!(!out.ok);
        assert_eq!(backend.0.load(std::sync::atomic::Ordering::SeqCst),2);
    }
}
