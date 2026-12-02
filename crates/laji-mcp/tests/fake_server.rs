//! 用进程内假 server（`tokio::io::duplex`）验证 MCP client 与 `McpTool`：
//! 握手、分页、内容渲染、isError、超时、断连、回应 server ping、对非 JSON 行的容错。

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use laji_core::ToolKind;
use laji_mcp::{build_tools, McpClient, McpError};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};
use tokio::sync::oneshot;

/// 假 server：`ping_answered` 在收到客户端对我们 ping 的响应时触发。
async fn fake_server(stream: DuplexStream, ping_answered: oneshot::Sender<()>) {
    let (rd, mut wr) = tokio::io::split(stream);
    let mut lines = BufReader::new(rd).lines();
    let mut ping_tx = Some(ping_answered);

    while let Ok(Some(line)) = lines.next_line().await {
        let msg: Value = serde_json::from_str(&line).unwrap();
        let id = msg.get("id").cloned();
        let method = msg
            .get("method")
            .and_then(Value::as_str)
            .map(str::to_string);

        // 客户端对我们 ping 的响应：有 id 无 method。
        if method.is_none() {
            if id == Some(json!("srv-ping")) {
                assert_eq!(msg["result"], json!({}));
                if let Some(tx) = ping_tx.take() {
                    let _ = tx.send(());
                }
            }
            continue;
        }

        let reply = match method.as_deref().unwrap() {
            "initialize" => Some(json!({
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "fake-mcp", "version": "0.0.1" }
            })),
            "notifications/initialized" => {
                // 握手完成后：发一行日志噪音、一条通知、再向客户端发 ping。
                wr.write_all(b"fake server started (not json)\n")
                    .await
                    .unwrap();
                wr.write_all(
                    format!(
                        "{}\n",
                        json!({"jsonrpc":"2.0","method":"notifications/tools/list_changed"})
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
                wr.write_all(
                    format!(
                        "{}\n",
                        json!({"jsonrpc":"2.0","id":"srv-ping","method":"ping"})
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
                None
            }
            "tools/list" => {
                let cursor = msg["params"].get("cursor").and_then(Value::as_str);
                Some(match cursor {
                    None => json!({
                        "tools": [{
                            "name": "echo",
                            "description": "Echo arguments back",
                            "inputSchema": { "type": "object", "properties": { "text": { "type": "string" } } }
                        }],
                        "nextCursor": "p2"
                    }),
                    Some("p2") => json!({
                        "tools": [
                            { "name": "fail", "inputSchema": {} },
                            { "name": "slow" },
                            { "name": "lookup", "annotations": { "readOnlyHint": true } },
                            { "name": "image" }
                        ]
                    }),
                    Some(other) => panic!("unexpected cursor {other}"),
                })
            }
            "tools/call" => {
                let name = msg["params"]["name"].as_str().unwrap();
                let args = msg["params"]["arguments"].clone();
                match name {
                    "echo" => Some(json!({
                        "content": [{ "type": "text", "text": format!("echo:{}", args["text"].as_str().unwrap_or("")) }]
                    })),
                    "fail" => Some(json!({
                        "content": [{ "type": "text", "text": "boom" }],
                        "isError": true
                    })),
                    "image" => Some(json!({
                        "content": [
                            { "type": "text", "text": "here" },
                            { "type": "image", "data": "AAAA", "mimeType": "image/png" },
                            { "type": "resource", "resource": { "uri": "file:///x", "text": "body" } },
                            { "type": "weird" }
                        ]
                    })),
                    "slow" => None,
                    "rpc_err" => {
                        let resp = json!({"jsonrpc":"2.0","id":id,"error":{"code":-32602,"message":"bad params"}});
                        wr.write_all(format!("{resp}\n").as_bytes()).await.unwrap();
                        continue;
                    }
                    other => panic!("unexpected tool {other}"),
                }
            }
            other => panic!("unexpected method {other}"),
        };

        if let (Some(result), Some(id)) = (reply, id) {
            let resp = json!({ "jsonrpc": "2.0", "id": id, "result": result });
            wr.write_all(format!("{resp}\n").as_bytes()).await.unwrap();
        }
    }
}

struct Fixture {
    client: Arc<McpClient>,
    ping_answered: oneshot::Receiver<()>,
    _server: tokio::task::JoinHandle<()>,
}

async fn connect(timeout: Duration) -> Fixture {
    let (client_side, server_side) = tokio::io::duplex(64 * 1024);
    let (tx, rx) = oneshot::channel();
    let server = tokio::spawn(fake_server(server_side, tx));
    let (rd, wr) = tokio::io::split(client_side);
    let client = McpClient::connect("fake", rd, wr, timeout).await.unwrap();
    Fixture {
        client: Arc::new(client),
        ping_answered: rx,
        _server: server,
    }
}

#[tokio::test]
async fn handshake_lists_paginated_tools_and_answers_server_ping() {
    let f = connect(Duration::from_secs(5)).await;
    assert_eq!(f.client.server_info().name, "fake-mcp");

    let tools = f.client.list_tools().await.unwrap();
    let names: Vec<_> = tools.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(names, vec!["echo", "fail", "slow", "lookup", "image"]);

    tokio::time::timeout(Duration::from_secs(2), f.ping_answered)
        .await
        .expect("client must answer server ping")
        .unwrap();
}

#[tokio::test]
async fn mcp_tool_names_kinds_and_schema() {
    let f = connect(Duration::from_secs(5)).await;
    let remote = f.client.list_tools().await.unwrap();

    let (untrusted, _) = build_tools(f.client.clone(), remote.clone(), ToolKind::Execute, false);
    let lookup = untrusted
        .iter()
        .find(|t| t.name() == "mcp:fake:lookup")
        .unwrap();
    assert_eq!(
        lookup.definition().kind,
        ToolKind::Execute,
        "annotations ignored by default"
    );

    let (trusted, _) = build_tools(f.client.clone(), remote, ToolKind::Execute, true);
    let lookup = trusted
        .iter()
        .find(|t| t.name() == "mcp:fake:lookup")
        .unwrap();
    assert_eq!(lookup.definition().kind, ToolKind::ReadOnly);
    let echo = trusted
        .iter()
        .find(|t| t.name() == "mcp:fake:echo")
        .unwrap();
    assert_eq!(
        echo.definition().kind,
        ToolKind::Execute,
        "no hint → server kind"
    );

    let slow = trusted
        .iter()
        .find(|t| t.name() == "mcp:fake:slow")
        .unwrap();
    let schema = slow.definition().parameters_schema;
    assert_eq!(schema["type"], "object");
    assert!(schema["properties"].is_object());
    assert!(echo
        .definition()
        .description
        .contains("Echo arguments back"));
}

#[tokio::test]
async fn invoke_renders_content_and_maps_is_error() {
    let f = connect(Duration::from_secs(5)).await;
    let remote = f.client.list_tools().await.unwrap();
    let (tools, _) = build_tools(f.client.clone(), remote, ToolKind::Execute, false);
    let get = |n: &str| tools.iter().find(|t| t.name() == n).unwrap().clone();

    let r = get("mcp:fake:echo")
        .invoke(r#"{"text":"hi"}"#, Path::new("/"))
        .await
        .unwrap();
    assert!(r.ok);
    assert_eq!(r.output, "echo:hi");

    let r = get("mcp:fake:echo")
        .invoke("", Path::new("/"))
        .await
        .unwrap();
    assert!(r.ok, "empty args → {{}}");

    let r = get("mcp:fake:echo")
        .invoke("[1,2]", Path::new("/"))
        .await
        .unwrap();
    assert!(!r.ok);
    assert!(r.output.contains("JSON object"));

    let r = get("mcp:fake:fail")
        .invoke("{}", Path::new("/"))
        .await
        .unwrap();
    assert!(!r.ok);
    assert_eq!(r.output, "boom");

    let r = get("mcp:fake:image")
        .invoke("{}", Path::new("/"))
        .await
        .unwrap();
    assert!(r.ok);
    assert!(r.output.contains("here"));
    assert!(r.output.contains("[image image/png 4 base64 bytes]"));
    assert!(r.output.contains("[resource file:///x]\nbody"));
    assert!(r.output.contains("[unsupported content block]"));
}

#[tokio::test]
async fn rpc_error_and_timeout_become_tool_failures() {
    let f = connect(Duration::from_millis(300)).await;

    let err = f.client.call_tool("rpc_err", json!({})).await.unwrap_err();
    assert!(
        matches!(err, McpError::Rpc(ref e) if e.code == -32602),
        "{err}"
    );

    let remote = f.client.list_tools().await.unwrap();
    let (tools, _) = build_tools(f.client.clone(), remote, ToolKind::Execute, false);
    let slow = tools.iter().find(|t| t.name() == "mcp:fake:slow").unwrap();
    let r = slow.invoke("{}", Path::new("/")).await.unwrap();
    assert!(!r.ok);
    assert!(r.output.contains("timed out"), "{}", r.output);

    // 超时后会话仍可用：pending 已清理，后续请求正常。
    let echo = tools.iter().find(|t| t.name() == "mcp:fake:echo").unwrap();
    let r = echo
        .invoke(r#"{"text":"again"}"#, Path::new("/"))
        .await
        .unwrap();
    assert!(r.ok);
}

#[tokio::test]
async fn server_disconnect_marks_client_closed_and_tools_report_unavailable() {
    let f = connect(Duration::from_secs(5)).await;
    let remote = f.client.list_tools().await.unwrap();
    let (tools, _) = build_tools(f.client.clone(), remote, ToolKind::Execute, false);

    // 结束假 server：其写端随任务 drop 关闭，client 读到 EOF。
    f._server.abort();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while !f.client.is_closed() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(f.client.is_closed());

    let echo = tools.iter().find(|t| t.name() == "mcp:fake:echo").unwrap();
    let r = echo.invoke("{}", Path::new("/")).await.unwrap();
    assert!(!r.ok);
    assert!(r.output.contains("unavailable"), "{}", r.output);
}
