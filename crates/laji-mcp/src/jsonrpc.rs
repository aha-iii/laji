//! JSON-RPC 2.0 消息类型（MCP 的传输基底）。
//!
//! 只实现 MCP 用到的子集：单条 request / response / notification，不支持 batch。
//! 入站消息用一个宽松结构 [`Incoming`] 解析，再按字段组合判定类别，
//! 因为 server 端实现质量参差，严格 tagged enum 会把可恢复的字段缺失变成断连。

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// JSON-RPC 预定义错误码；client 回应 server 请求时使用。
pub const METHOD_NOT_FOUND: i64 = -32601;

#[derive(Debug, Serialize)]
pub struct Request<'a> {
    pub jsonrpc: &'static str,
    pub id: u64,
    pub method: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

impl<'a> Request<'a> {
    pub fn new(id: u64, method: &'a str, params: Option<Value>) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            method,
            params,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Notification<'a> {
    pub jsonrpc: &'static str,
    pub method: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

impl<'a> Notification<'a> {
    pub fn new(method: &'a str, params: Option<Value>) -> Self {
        Self {
            jsonrpc: "2.0",
            method,
            params,
        }
    }
}

/// 回应 server → client 请求（`ping`、以及我们不支持的 `sampling/*` 等）。
#[derive(Debug, Serialize)]
pub struct Response {
    pub jsonrpc: &'static str,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl Response {
    pub fn ok(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: Value, code: i64, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(RpcError {
                code,
                message: message.into(),
                data: None,
            }),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, thiserror::Error)]
#[error("rpc error {code}: {message}")]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// 任意入站消息。判定规则：
/// - 有 `id` 且有 `result` 或 `error` → 对我们请求的响应；
/// - 有 `method` 且有 `id` → server 发起的请求；
/// - 有 `method` 无 `id` → 通知。
#[derive(Debug, Deserialize)]
pub struct Incoming {
    #[serde(default)]
    pub id: Option<Value>,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub params: Option<Value>,
    #[serde(default)]
    pub result: Option<Value>,
    #[serde(default)]
    pub error: Option<RpcError>,
}

pub enum Classified {
    Response {
        id: Value,
        result: Result<Value, RpcError>,
    },
    ServerRequest {
        id: Value,
        method: String,
        params: Option<Value>,
    },
    Notification {
        method: String,
        params: Option<Value>,
    },
    /// 既不是响应也没有 method；忽略并记日志。
    Malformed,
}

impl Incoming {
    pub fn classify(self) -> Classified {
        match (self.id, self.method) {
            (Some(id), None) => {
                let result = match (self.result, self.error) {
                    (_, Some(e)) => Err(e),
                    (Some(r), None) => Ok(r),
                    // 有 id 但 result/error 都缺：按协议是非法响应，当作 null 结果处理
                    // 比断连更稳（部分 server 对空结果省略字段）。
                    (None, None) => Ok(Value::Null),
                };
                Classified::Response { id, result }
            }
            (Some(id), Some(method)) => Classified::ServerRequest {
                id,
                method,
                params: self.params,
            },
            (None, Some(method)) => Classified::Notification {
                method,
                params: self.params,
            },
            (None, None) => Classified::Malformed,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_response_request_notification() {
        let r: Incoming = serde_json::from_str(r#"{"jsonrpc":"2.0","id":1,"result":{}}"#).unwrap();
        assert!(matches!(r.classify(), Classified::Response { .. }));

        let e: Incoming =
            serde_json::from_str(r#"{"jsonrpc":"2.0","id":2,"error":{"code":-1,"message":"x"}}"#)
                .unwrap();
        match e.classify() {
            Classified::Response { result: Err(e), .. } => assert_eq!(e.code, -1),
            _ => panic!(),
        }

        let q: Incoming =
            serde_json::from_str(r#"{"jsonrpc":"2.0","id":"s1","method":"ping"}"#).unwrap();
        assert!(matches!(q.classify(), Classified::ServerRequest { .. }));

        let n: Incoming =
            serde_json::from_str(r#"{"jsonrpc":"2.0","method":"notifications/progress"}"#).unwrap();
        assert!(matches!(n.classify(), Classified::Notification { .. }));
    }

    #[test]
    fn request_serializes_without_null_params() {
        let s = serde_json::to_string(&Request::new(7, "tools/list", None)).unwrap();
        assert_eq!(s, r#"{"jsonrpc":"2.0","id":7,"method":"tools/list"}"#);
    }
}
